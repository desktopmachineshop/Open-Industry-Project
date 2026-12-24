//! A camera on the network, for vision software that takes GigE Vision cameras: GVCP control, GVSP streaming and a
//! GenICam description of its features. The pictures come from a [`Source`].
//!
//! One device has one IPv4 address and the fixed port 3956, so a [`server::Server`] is one camera on one adapter.

mod device;
mod gvsp;
mod image;
pub mod nic;
pub mod server;
mod xml;

pub use device::{Identity, Settings, Status};
pub use image::{PixelFormat, Picture, Pixels};

/// The UDP port that every GigE Vision device takes commands on.
pub const PORT: u16 = 3956;

/// Where the pictures come from. It may take as long as a picture needs.
pub trait Source: Send + Sync + 'static {
    fn picture(&self) -> Result<Picture, String>;
}
