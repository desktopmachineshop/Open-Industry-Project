import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { partDisplayName } from '../../../core/parts/partDisplayName'
import { getPackage } from '../../../core/parts/partRegistry'
import { cameraId, resolveCamera } from '../../../core/parts/partCamera'
import type { PartInstance } from '../../../core/types'
import { rtspAddress } from '../../links/liveCameras'
import { liveLinkApi, onLiveLinkReveal, takeLiveLinkReveal, type LiveLinkState } from '../../links/liveLink'
import { gigeApi, gigeCameras, onGigeReveal, takeGigeReveal, type GigeAdapter, type GigeCameraSession, type GigeCameraState, type GigeOptions } from '../../links/gigeCamera'
import { agentDoorApi, onAgentDoorReveal, takeAgentDoorReveal, type AgentDoorState } from '../../agent/desktopAgent'
import { defineMessages, t } from '../../../core/i18n'
import { CopyButton, Group, keepKeys, Row, SM, Switch, useRevealRequest } from './shared'

const M = defineMessages('settings', {
  liveLink: 'Live link',
  liveLinkAllow: 'Let other programs watch the running program',
  liveLinkHint: 'a program or web page you let connect can see its values. It asks here first, with what it will change, and is listed below with what it may do.',
  liveLinkConnection: 'Connection',
  liveLinkConnectionHint: 'for a program that cannot ask to connect: the address and the token in one, to paste into it',
  liveClientLocal: 'a program on this computer',
  liveRefused: 'Refused page',
  liveRefusedHint: '{origin} asked to connect and you said no, so it is not asked about again',
  liveRefusedAskAgain: 'Ask again',
  liveTagWrite: 'changes values',
  liveTagForce: 'forces values',
  liveTagControl: 'runs and stops',
  liveTagLoad: 'loads programs',
  liveLinkUrl: 'Address',
  liveLinkUrlHint: 'give this and the token to the program that is to watch',
  liveLinkToken: 'Token',
  liveLinkTokenHint: 'whoever has it can watch, and change what the switches below allow. A new one disconnects them.',
  liveLinkNewToken: 'New token',
  liveCamera: '{name} video',
  liveCameraHint: 'an RTSP address for vision software on this computer. It holds the token.',
  liveCameras: 'Camera video',
  liveCamerasOff: 'not sent over RTSP, because another program uses port 5191',
  liveWrite: 'Let them change values',
  liveWriteHint: 'one write, as in the Watch panel',
  liveForce: 'Let them force values',
  liveForceHint: 'a held value, and releasing any force',
  liveControl: 'Let them run and stop',
  liveControlHint: 'run, pause, stop and reload the simulation',
  liveLoad: 'Let them load a program',
  liveLoadHint: 'put a compiled program in the project, as PLC > Load Compiled Program does',
  liveLinkCouldNotStart: 'The live link could not start: {error}',
  liveLinkNotStarted: 'off this time: {error}. Turn it on to try again.',
  gige: 'Network cameras',
  gigeOn: 'Put cameras of the scene on the network',
  gigeOnHint: 'vision software finds them as GigE Vision cameras. Programs on that network can see their pictures without a password. They stay on for every project, also after a restart, until you turn them off here. The Inspector has their resolution, frame rate, exposure and other settings.',
  gigeNoCameras: 'on, and the scene has no camera to show. A Vision Camera joins as soon as you add it.',
  gigeAdapter: 'Network adapter',
  gigeAdapterHint: 'the one that is connected to the vision software',
  gigeAdapterAway: '{ip} (not connected)',
  gigeAddresses: 'Addresses',
  gigeShared: 'One address for all cameras',
  gigeSeparate: 'An address for each camera',
  gigeSharedHint: 'one device with a stream for each camera. It needs no administrator, but some vision software opens only the first stream.',
  gigeSeparateHint: 'each camera is a device, which suits all vision software. The system asks for an administrator to lend the adapter the addresses it lacks, until the cameras are turned off or the app closes.',
  gigeFirst: 'First extra address',
  gigeFirstHint: 'leave it empty to use addresses that nothing answers at. Ask who runs the network which ones are reserved, since a device that is switched off does not answer.',
  gigeFirstAny: 'automatic',
  gigeLacking: { one: 'A camera needs an address', other: '{n} cameras need an address' },
  gigeLackingHint: 'the network adapter has too few. The system asks for an administrator to add more.',
  gigeAdd: 'Add addresses',
  gigeAsking: 'Waiting for the system',
  gigeSoftware: 'Vision software',
  gigeSearched: { one: '{ip} looked for cameras {n} second ago. No program is connected to one.', other: '{ip} looked for cameras {n} seconds ago. No program is connected to one.' },
  gigeNotSearched: 'nothing has looked for cameras yet. If your vision software does not find them, check that it uses the same network and that no firewall blocks UDP port 3956 on either side.',
  gigeIncluded: 'included when you turn the cameras on',
  gigeLeftOut: 'left out',
  gigeOpening: 'starting',
  gigeNoAddress: 'not on the network, since it has no address',
  gigeAt: 'stream {n} of {address}',
  gigeWaiting: '{where}, waiting for vision software',
  gigeConnected: '{where}, connected to {client}',
  gigeStreaming: '{where}, sending to {client}: {frames} pictures',
  gigeRate: '{where}, sending to {client}: {fps} of {target} pictures a second',
  gigeSlow: 'Too slow: {status}. Lower the resolution or the frame rate, or turn cameras off.',
  gigeResent: { one: '{status}. {n} packet was lost and sent again.', other: '{status}. {n} packets were lost and sent again.' },
  gigeChanged: '{status}. The last change takes effect when {client} disconnects.',
  gigeProblem: '{where}, the last picture was not sent: {error}',
  agentConnections: 'Agent connections',
  allowAgents: 'Allow AI agents to connect',
  allowAgentsHint: 'lets an AI agent on this computer edit and run the open project. Any program on this computer can connect while it is on.',
  agentCouldNotStart: 'Agent connections could not start: {error}',
  agentUrl: 'Server address',
  agentUrlHint: 'give this to your agent as an MCP server',
})

/** The permissions in the order they are asked about, and a paired program's short word for each in Settings. */
const LIVE_KINDS = ['write', 'force', 'control', 'load'] as const
const LIVE_KIND_TAG = { write: M.liveTagWrite, force: M.liveTagForce, control: M.liveTagControl, load: M.liveTagLoad }

/** Whether this shell offers either connection. The browser offers neither, so it shows no Connections category. */
export function hasConnections(): boolean {
  return agentDoorApi() !== null || liveLinkApi() !== null || gigeApi() !== null
}

/**
 * Whether an AI agent may drive this editor over MCP (the desktop app's agent door, docs/agent-tools.md), and the
 * address to give it. Desktop only. Main owns the server and the choice: turning it on asks in a native dialog
 * first, and the answer is remembered for the session (apps/native/src/services/mcp.rs). Help > Agent
 * Connections... opens Settings on this group.
 */
function AgentConnectionsGroup(): ReactElement | null {
  const [api] = useState(agentDoorApi)
  const [door, setDoor] = useState<AgentDoorState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!api) return
    let live = true
    api
      .doorState()
      .then((s) => {
        if (live) setDoor(s)
      })
      .catch((e: unknown) => console.warn('[oip] reading the agent door failed', e))
    const off = api.onDoorChange((s) => setDoor(s))
    return () => {
      live = false
      off()
    }
  }, [api])
  // served once the state has rendered the group at its full height
  const ref = useRevealRequest('connections', takeAgentDoorReveal, onAgentDoorReveal, door !== null)
  if (!api || !door) return null
  const toggle = (on: boolean): void => {
    setBusy(true)
    setError('')
    api
      .setDoor(on)
      .then((s) => {
        setDoor({ enabled: s.enabled, url: s.url })
        if (s.error) setError(t(M.agentCouldNotStart, { error: s.error }))
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }
  return (
    <Group title={t(M.agentConnections)} testId="settings-agent-connections" sectionRef={ref}>
      <Row label={t(M.allowAgents)} hint={error || t(M.allowAgentsHint)}>
        <Switch testId="setting-agent-door" checked={door.enabled} disabled={busy} onChange={toggle} />
      </Row>
      {door.enabled && (
        <Row label={t(M.agentUrl)} hint={t(M.agentUrlHint)}>
          <span className="setting-control-pair">
            <span className="setting-path" data-testid="setting-agent-url" title={door.url}>
              {door.url}
            </span>
            <CopyButton text={door.url} testId="setting-agent-copy-url" />
          </span>
        </Row>
      )}
    </Group>
  )
}

/** The cameras of the scene that take colour pictures. RTSP carries no depth pictures. */
function colorCameras(parts: readonly PartInstance[]): { id: string; name: string }[] {
  return parts.flatMap((p) => {
    const rig = p.type === 'part' ? getPackage(p.packageId)?.geometry : undefined
    if (p.type !== 'part' || rig?.kind !== 'rig') return []
    const name = partDisplayName(p, parts)
    const eyes = rig.links.filter((l) => l.camera && !resolveCamera(l.camera, p.params).depth)
    return eyes.map((l) => ({ id: cameraId(p.id, l.name), name: eyes.length > 1 ? `${name} ${l.name}` : name }))
  })
}

/** Whether another program on this computer may watch the running program (docs/live-link.md), and what to give it.
 *  Desktop only. As with agent connections, main owns the server and asks the person itself. */
function LiveLinkGroup({ parts }: { parts: readonly PartInstance[] }): ReactElement | null {
  const [api] = useState(liveLinkApi)
  const [link, setLink] = useState<LiveLinkState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!api) return
    let live = true
    api
      .linkState()
      .then((s) => {
        if (live) setLink(s)
      })
      .catch((e: unknown) => console.warn('[oip] reading the live link failed', e))
    const off = api.onLinkChange((s) => setLink(s))
    return () => {
      live = false
      off()
    }
  }, [api])
  // the toolbar's indicator opens Settings here (links/liveLink.ts requestLiveLinkReveal)
  const ref = useRevealRequest('connections', takeLiveLinkReveal, onLiveLinkReveal, link !== null)
  if (!api || !link) return null
  const run = (what: Promise<LiveLinkState & { error?: string }>): void => {
    setBusy(true)
    setError('')
    what
      .then(({ error: failed, ...s }) => {
        setLink(s)
        if (failed) setError(t(M.liveLinkCouldNotStart, { error: failed }))
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }
  return (
    <Group title={t(M.liveLink)} testId="settings-live-link" sectionRef={ref}>
      <Row label={t(M.liveLinkAllow)} hint={error || (!link.enabled && link.failed ? t(M.liveLinkNotStarted, { error: link.failed }) : t(M.liveLinkHint))}>
        <Switch testId="setting-live-link" checked={link.enabled} disabled={busy} onChange={(on) => run(api.setLink(on))} />
      </Row>
      {link.enabled && (
        <>
          {(link.clients ?? []).map((c) => (
            <Row key={c.id} label={c.name} hint={c.origin ?? t(M.liveClientLocal)}>
              <span className="setting-control-pair" data-testid={`setting-live-client-${c.id}`}>
                {/* what this program may do, which it asked for and was allowed; the switches below are the token's */}
                {LIVE_KINDS.filter((k) => c.allowed?.[k]).map((k) => (
                  <span key={k} className="setting-path">
                    {t(LIVE_KIND_TAG[k])}
                  </span>
                ))}
                <button type="button" className="setting-button" data-testid={`setting-live-remove-${c.id}`} disabled={busy} onClick={() => run(api.removeClient(c.id))}>
                  {t(SM.remove)}
                </button>
              </span>
            </Row>
          ))}
          {api.forgetRefused &&
            (link.refused ?? []).map((origin) => (
              <Row key={origin} label={t(M.liveRefused)} hint={t(M.liveRefusedHint, { origin })}>
                <button type="button" className="setting-button" data-testid="setting-live-ask-again" disabled={busy} onClick={() => api.forgetRefused && run(api.forgetRefused(origin))}>
                  {t(M.liveRefusedAskAgain)}
                </button>
              </Row>
            ))}
          <Row label={t(M.liveLinkConnection)} hint={t(M.liveLinkConnectionHint)}>
            {/* the token after a #, which a client splits off (docs/live-link.md, The token in Settings) */}
            <CopyButton text={`${link.url}#${link.token}`} testId="setting-live-copy-connection" />
          </Row>
          <Row label={t(M.liveLinkUrl)} hint={t(M.liveLinkUrlHint)}>
            <span className="setting-control-pair">
              <span className="setting-path" data-testid="setting-live-url" title={link.url}>
                {link.url}
              </span>
              <CopyButton text={link.url} testId="setting-live-copy-url" />
            </span>
          </Row>
          <Row label={t(M.liveLinkToken)} hint={t(M.liveLinkTokenHint)}>
            {/* not shown: a screen is shared and recorded more often than a clipboard */}
            <span className="setting-control-pair">
              <CopyButton text={link.token} testId="setting-live-copy-token" />
              <button type="button" className="setting-button" data-testid="setting-live-new-token" disabled={busy} onClick={() => run(api.newToken())}>
                {t(M.liveLinkNewToken)}
              </button>
            </span>
          </Row>
          {link.rtsp === null && (
            <Row label={t(M.liveCameras)} hint={t(M.liveCamerasOff)}>
              <span className="setting-path">rtsp://127.0.0.1:5191</span>
            </Row>
          )}
          {link.rtsp &&
            colorCameras(parts).map(({ id, name }) => (
              <Row key={id} label={t(M.liveCamera, { name })} hint={t(M.liveCameraHint)}>
                <CopyButton text={rtspAddress(link.rtsp!, link.token, id)} testId={`setting-live-rtsp-${id}`} />
              </Row>
            ))}
          {(
            [
              ['write', M.liveWrite, M.liveWriteHint],
              ['force', M.liveForce, M.liveForceHint],
              ['control', M.liveControl, M.liveControlHint],
              ['load', M.liveLoad, M.liveLoadHint],
            ] as const
          ).map(([what, label, hint]) => (
            <Row key={what} label={t(label)} hint={t(hint)}>
              <Switch testId={`setting-live-${what}`} checked={link.allowed[what]} disabled={busy} onChange={(on) => run(api.setAllowed(what, on))} />
            </Row>
          ))}
        </>
      )}
    </Group>
  )
}

/** What a network camera does, in a line. */
function gigeStatus(c: GigeCameraState): string {
  const { client, fps, target, resent } = c
  if (c.without) return t(M.gigeNoAddress)
  if (!c.address) return t(M.gigeOpening)
  const where = c.stream === null ? c.address : t(M.gigeAt, { n: c.stream, address: c.address })
  if (!client) return t(M.gigeWaiting, { where })
  let status = t(M.gigeConnected, { where, client })
  if (c.problem) status = t(M.gigeProblem, { where, error: c.problem })
  else if (c.streaming && (fps === null || target === null)) status = t(M.gigeStreaming, { where, client, frames: c.frames })
  else if (c.streaming) status = t(M.gigeRate, { where, client, fps: fps!.toFixed(1), target: target!.toFixed(1) })
  if (c.slow) return t(M.gigeSlow, { status })
  if (c.changed) return t(M.gigeChanged, { status, client })
  return resent > 0 ? t(M.gigeResent, { count: resent, n: resent, status }) : status
}

/** Cameras of the scene as GigE Vision devices (docs/native-services.md, "Network cameras"). Desktop only. The shell
 *  asks the person before it opens the port. */
function NetworkCamerasGroup({ session }: { session: GigeCameraSession }): ReactElement {
  const { on, options, cameras, error, problem, asking, refused, searched } = useSyncExternalStore(session.subscribe, session.state)
  const [adapters, setAdapters] = useState<GigeAdapter[] | null>(null)
  const [failed, setFailed] = useState('')
  const [first, setFirst] = useState(options.first)
  const ref = useRevealRequest('connections', takeGigeReveal, onGigeReveal, true)
  // The adapters are read again when the cameras have trouble with theirs.
  useEffect(() => {
    let live = true
    session
      .adapters()
      .then(({ adapters: found = [], error: e = '' }) => {
        if (!live) return
        setAdapters(found)
        setFailed(e)
      })
      .catch((e: unknown) => live && setFailed(e instanceof Error ? e.message : String(e)))
    return () => {
      live = false
    }
  }, [session, problem, options.adapter])
  const there = adapters?.some((a) => a.ip === options.adapter) ?? true
  // A choice that is not connected stays while the cameras are on, since they wait for it.
  const adapter = there || on ? options.adapter || (adapters?.[0]?.ip ?? '') : (adapters?.[0]?.ip ?? '')
  const wrong = error || (on ? problem : failed)
  const lacking = cameras.filter((c) => c.without).length
  const change = (next: Partial<GigeOptions>): void => {
    const all = { ...options, adapter, ...next }
    if (on) void session.start(all)
    else session.choose(all)
  }
  const keepFirst = (): void => {
    if (first.trim() !== options.first) session.choose({ ...options, first: first.trim() })
  }
  return (
    <Group title={t(M.gige)} testId="settings-gige" sectionRef={ref}>
      <Row label={t(M.gigeOn)} hint={wrong || t(on && cameras.length === 0 ? M.gigeNoCameras : M.gigeOnHint)} warn={wrong !== ''}>
        <Switch testId="setting-gige" checked={on} disabled={!on && !adapter} onChange={(yes) => (yes ? void session.start({ ...options, adapter }) : session.stop())} />
      </Row>
      <Row label={t(M.gigeAdapter)} hint={t(M.gigeAdapterHint)}>
        <select className="setting-select" data-testid="setting-gige-adapter" value={adapter} onChange={(e) => change({ adapter: e.target.value })}>
          {adapters?.map((a) => (
            <option key={a.ip} value={a.ip}>
              {`${a.name} (${a.ip})`}
            </option>
          ))}
          {!there && on && <option value={adapter}>{t(M.gigeAdapterAway, { ip: adapter })}</option>}
        </select>
      </Row>
      {(cameras.length > 1 || options.separate) && (
        <Row label={t(M.gigeAddresses)} hint={t(options.separate ? M.gigeSeparateHint : M.gigeSharedHint)}>
          <select
            className="setting-select"
            data-testid="setting-gige-addresses"
            value={options.separate ? 'separate' : 'shared'}
            onChange={(e) => change({ separate: e.target.value === 'separate' })}
          >
            <option value="shared">{t(M.gigeShared)}</option>
            <option value="separate">{t(M.gigeSeparate)}</option>
          </select>
        </Row>
      )}
      {options.separate && (
        <Row label={t(M.gigeFirst)} hint={t(M.gigeFirstHint)}>
          <input
            className="setting-input"
            data-testid="setting-gige-first"
            type="text"
            maxLength={15}
            placeholder={t(M.gigeFirstAny)}
            value={first}
            onChange={(e) => setFirst(e.target.value)}
            onBlur={keepFirst}
            onKeyDown={keepKeys}
          />
        </Row>
      )}
      {lacking > 0 && (
        <Row label={t(M.gigeLacking, { count: lacking, n: lacking })} hint={refused || t(M.gigeLackingHint)} warn>
          <button type="button" className="setting-button" data-testid="setting-gige-lend" disabled={asking} onClick={() => void session.lend()}>
            {t(asking ? M.gigeAsking : M.gigeAdd)}
          </button>
        </Row>
      )}
      {on && !problem && cameras.some((c) => c.address) && cameras.every((c) => !c.client) && (
        <Row label={t(M.gigeSoftware)} hint={searched ? t(M.gigeSearched, { count: searched.seconds, n: searched.seconds, ip: searched.ip }) : t(M.gigeNotSearched)}>
          <></>
        </Row>
      )}
      {cameras.map((c) => (
        <Row key={c.id} label={c.name} hint={!c.included ? t(M.gigeLeftOut) : on ? gigeStatus(c) : t(M.gigeIncluded)} warn={c.included && (c.slow || c.without)}>
          <Switch testId={`setting-gige-camera-${c.id}`} checked={c.included} onChange={(yes) => void session.include(c.id, yes)} />
        </Row>
      ))}
    </Group>
  )
}

export function ConnectionsCategory({ parts }: { parts: readonly PartInstance[] }): ReactElement {
  const cameras = gigeCameras()
  return (
    <>
      <AgentConnectionsGroup />
      <LiveLinkGroup parts={parts} />
      {cameras && <NetworkCamerasGroup session={cameras} />}
    </>
  )
}
