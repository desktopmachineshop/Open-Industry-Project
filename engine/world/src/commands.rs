//! Direct controls on a compiled contact world. Each input is decoded
//! before changing state, including during a replay.
use super::{Tags, World};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Command<'a> {
    SetTags {
        tags: Tags,
    },
    SetDrivenTags {
        tags: Vec<String>,
    },
    UsePart {
        part_id: &'a str,
    },
    Dispense {
        part_id: &'a str,
        link: &'a str,
    },
    CameraResult {
        part_id: &'a str,
        #[serde(flatten)]
        picture: crate::devices::Picture,
    },
    Adopt {
        body_id: u32,
        part_id: &'a str,
    },
    MoveBody {
        part_id: &'a str,
        position: [f32; 3],
        rotation: Option<[f32; 4]>,
    },
    FreezeBody {
        part_id: &'a str,
        frozen: bool,
    },
    HoldBody {
        part_id: &'a str,
        held: bool,
    },
    SetHoldTarget {
        part_id: &'a str,
        position: [f64; 3],
        rotation_y: f64,
    },
    SetPilotBody {
        position: Option<[f64; 3]>,
    },
    GrabBody {
        body_id: u32,
    },
    SetGrabbedPose {
        body_id: u32,
        position: [f32; 3],
        quat: [f32; 4],
    },
    ReleaseBody {
        body_id: u32,
    },
    #[serde(other)]
    Other,
}

impl<'a> Command<'a> {
    fn read(message: &'a Value) -> Result<Self, String> {
        // Named hand devices need the script host.
        // Never turn a named press into a press on the whole device.
        if message["type"] == "usePart" && message.get("link").is_some() {
            return Ok(Self::Other);
        }
        Self::deserialize(message).map_err(|e| format!("Invalid world control: {e}"))
    }
}

impl World {
    // A plan can contain the initial controller before its runProgram input.
    // Earlier operator commands have no target, including during replay.
    pub(super) fn inactive_plc_input(&self, op: &str, awaiting_program: bool) -> bool {
        (awaiting_program || !self.has_plc())
            && matches!(
                op,
                "setForces"
                    | "forceTag"
                    | "writePlcVars"
                    | "resetScanTimes"
                    | "setScanPeriod"
                    | "controlMachinePlc"
                    | "rebindProgram"
            )
    }

    pub fn magazines(&self) -> impl Iterator<Item = (&str, &str)> {
        self.parts.iter().flat_map(|part| {
            part.rig
                .iter()
                .flat_map(|rig| rig.magazine_names())
                .map(move |link| (part.id.as_str(), link))
        })
    }

    /// False means the command requires a different host. No state changed.
    pub fn control(&mut self, message: &Value) -> Result<bool, String> {
        if message["type"] == "reloadPackage" {
            return self.reload_package(&message["pkg"]);
        }
        if message["type"] == "rebindProgram"
            || self
                .guided
                .as_ref()
                .is_some_and(|line| line.transfer.is_some())
        {
            return self.control_scene(message, &Value::Null, &[], &mut None);
        }
        self.apply_control(Command::read(message)?)
    }

    // A driven presence sensor displays the command and withdraws its own
    // sample. The guided solver only supports measuring these sensors.
    pub(crate) fn prepare_drives(
        &mut self,
        names: &[String],
        scene: &Value,
        catalog: &[u8],
        edits: &mut Option<crate::SceneEdits>,
    ) -> Result<bool, String> {
        if self
            .guided
            .as_ref()
            .is_some_and(|line| names.iter().any(|name| line.owns_eye(name)))
        {
            let Some(bound) = self.transfer_guided_to_contact(scene, catalog)? else {
                return Ok(false);
            };
            *edits = Some(bound);
        }
        Ok(true)
    }

    pub(crate) fn control_scene(
        &mut self,
        message: &Value,
        scene: &Value,
        catalog: &[u8],
        edits: &mut Option<crate::SceneEdits>,
    ) -> Result<bool, String> {
        use Command::*;
        if message["type"] == "rebindProgram" {
            return self
                .rebind_program(message, scene, catalog, edits)
                .map_err(crate::plc::ScanError::into_string);
        }
        let command = Command::read(message)?;
        if let Some(line) = &self.guided {
            // A release or a target without an active grip has no effect.
            // Preserve guided motion for these inputs, including during seek.
            match &command {
                Other => return Ok(false),
                SetTags { .. } | UsePart { .. } | Dispense { .. } | CameraResult { .. } => {
                    return self.apply_control(command);
                }
                SetDrivenTags { tags } => {
                    if !self.prepare_drives(tags, scene, catalog, edits)? {
                        return Ok(false);
                    }
                    return self.apply_control(command);
                }
                SetHoldTarget { .. }
                | SetGrabbedPose { .. }
                | ReleaseBody { .. }
                | SetPilotBody { position: None } => return Ok(true),
                MoveBody { part_id, .. }
                | FreezeBody { part_id, .. }
                | HoldBody { part_id, .. }
                    if !line.has_authored(part_id) =>
                {
                    return Ok(true);
                }
                _ => {}
            }
            let Some(bound) = self.transfer_guided_to_contact(scene, catalog)? else {
                return Ok(false);
            };
            *edits = Some(bound);
        }
        self.apply_control(command)
    }

    /// A part trial supplies the complete external image at each boundary.
    pub(crate) fn trial_inputs(&mut self, inputs: Tags) -> Result<bool, String> {
        if self.driven.keys().ne(inputs.keys())
            && !self.apply_control(Command::SetDrivenTags {
                tags: inputs.keys().cloned().collect(),
            })?
        {
            return Ok(false);
        }
        self.apply_control(Command::SetTags { tags: inputs })
    }

    fn apply_control(&mut self, command: Command) -> Result<bool, String> {
        use Command::*;
        match command {
            UsePart { part_id } => self.use_part(part_id)?,
            Dispense { part_id, link } => {
                let rig = self
                    .parts
                    .iter_mut()
                    .find(|p| p.id == part_id)
                    .and_then(|p| p.rig.as_mut());
                if !rig.is_some_and(|rig| rig.dispense(link)) {
                    return Err(format!("No magazine \"{link}\" on part \"{part_id}\""));
                }
            }
            CameraResult { part_id, picture } => self.camera_result(part_id, picture),
            SetTags { tags } => {
                if tags
                    .values()
                    .any(|t| !(t.is_boolean() || t.is_number() || t.is_string()))
                {
                    return Err("Invalid external tag value".into());
                }
                self.bus.links(tags);
            }
            SetDrivenTags { tags } => {
                if self
                    .guided
                    .as_ref()
                    .is_some_and(|line| tags.iter().any(|tag| line.owns_eye(tag)))
                {
                    return Ok(false);
                }
                self.driven = tags
                    .into_iter()
                    .map(|name| (name, Value::Bool(true)))
                    .collect();
                self.requested_drives = self.driven.len();
                self.bind_bus();
            }
            Other => return Ok(false),
            FreezeBody { part_id, frozen } => {
                if let Some(line) = &mut self.guided {
                    return line.pin(part_id, frozen);
                }
                self.cargo.pin(part_id, frozen)?;
            }
            _ if self.guided.is_some() => return Ok(false),
            Adopt { body_id, part_id } => self.cargo.adopt(body_id, part_id),
            MoveBody {
                part_id,
                position,
                rotation,
            } => self.cargo.move_part(part_id, position, rotation)?,
            HoldBody { part_id, held } => self.cargo.carry(part_id, held)?,
            SetHoldTarget {
                part_id,
                position,
                rotation_y,
            } => self.cargo.aim(part_id, position, rotation_y),
            SetPilotBody { position } => self.cargo.set_pilot(position)?,
            GrabBody { body_id } => self.cargo.grab(body_id)?,
            SetGrabbedPose {
                body_id,
                position,
                quat,
            } => self.cargo.pose_grip(body_id, position, quat)?,
            ReleaseBody { body_id } => self.cargo.drop_grip(body_id)?,
        }
        Ok(true)
    }

    pub(super) fn drive_controls(&mut self) -> Result<(), String> {
        self.cargo.drive_holds()
    }
}
