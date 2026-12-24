import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { liveLinkApi, onLiveLinkReveal, takeLiveLinkReveal, type LiveLinkState } from '../../links/liveLink'
import { gigeApi, gigeCameras, onGigeReveal, takeGigeReveal, type GigeAdapter, type GigeCameraSession, type GigeCameraState } from '../../links/gigeCamera'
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
  gigeOnHint: 'vision software finds them as GigE Vision cameras. Programs on that network can see their pictures without a password. The Inspector has their resolution, frame rate, exposure and other settings.',
  gigeNoCameras: 'add a Vision Camera to the scene first',
  gigeAdapter: 'Network adapter',
  gigeAdapterHint: 'the one that is connected to the vision software',
  gigeAddresses: 'Addresses',
  gigeShared: 'One address for all cameras',
  gigeSeparate: 'An address for each camera',
  gigeSharedHint: 'one device with a stream for each camera. It needs no administrator, but some vision software opens only the first stream.',
  gigeSeparateHint: 'each camera is a device, which suits all vision software. The system asks for an administrator to lend the adapter the addresses it lacks, until the cameras are turned off.',
  gigeFirst: 'First extra address',
  gigeFirstHint: 'leave it empty to use addresses that nothing answers at. Ask who runs the network which ones are reserved, since a device that is switched off does not answer.',
  gigeFirstAny: 'automatic',
  gigeIncluded: 'included when you turn the cameras on',
  gigeLeftOut: 'left out',
  gigeOpening: 'starting',
  gigeAt: 'stream {n} of {address}',
  gigeWaiting: '{where}, waiting for vision software',
  gigeConnected: '{where}, connected to {client}',
  gigeStreaming: '{where}, sending to {client}: {frames} pictures',
  gigeRate: '{where}, sending to {client}: {fps} of {target} pictures a second',
  gigeSlow: 'Too slow: {status}. Lower the resolution or the frame rate, or turn cameras off.',
  gigeProblem: '{where}, the last picture was not sent: {error}',
  gigeStopped: 'The cameras are off: {error}',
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

/** Whether another program on this computer may watch the running program (docs/live-link.md), and what to give it.
 *  Desktop only. As with agent connections, main owns the server and asks the person itself. */
function LiveLinkGroup(): ReactElement | null {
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
function gigeStatus(c: GigeCameraState, stream: number | null): string {
  const where = stream === null ? c.address : t(M.gigeAt, { n: stream, address: c.address })
  const { client, fps, target } = c
  if (!c.address) return t(M.gigeOpening)
  if (!client) return t(M.gigeWaiting, { where })
  if (c.problem) return t(M.gigeProblem, { where, error: c.problem })
  if (!c.streaming) return t(M.gigeConnected, { where, client })
  if (fps === null || target === null) return t(M.gigeStreaming, { where, client, frames: c.frames })
  const status = t(M.gigeRate, { where, client, fps: fps.toFixed(1), target: target.toFixed(1) })
  return c.slow ? t(M.gigeSlow, { status }) : status
}

/** Cameras of the scene as GigE Vision devices (docs/native-services.md, "Network cameras"). Desktop only. The shell
 *  asks the person before it opens the port. */
function NetworkCamerasGroup({ session }: { session: GigeCameraSession }): ReactElement {
  const state = useSyncExternalStore(session.subscribe, session.state)
  const [cameras] = useState(() => session.cameras())
  const [adapters, setAdapters] = useState<GigeAdapter[]>([])
  const [failed, setFailed] = useState('')
  const [left, setLeft] = useState<ReadonlySet<string>>(() => new Set(state.phase === 'off' ? [] : cameras.map((c) => c.id).filter((id) => !state.cameras.some((c) => c.id === id))))
  const [adapter, setAdapter] = useState(state.options.adapter)
  const [separate, setSeparate] = useState(state.options.separate)
  const [first, setFirst] = useState(state.options.first)
  const ref = useRevealRequest('connections', takeGigeReveal, onGigeReveal, true)
  useEffect(() => {
    let live = true
    session
      .adapters()
      .then(({ adapters: found = [], error = '' }) => {
        if (!live) return
        setAdapters(found)
        setFailed(error)
        setAdapter((a) => (found.some((f) => f.ip === a) ? a : (found[0]?.ip ?? '')))
      })
      .catch((e: unknown) => live && setFailed(e instanceof Error ? e.message : String(e)))
    return () => {
      live = false
    }
  }, [session])
  const off = state.phase === 'off'
  const stopped = off ? state.error || failed : ''
  const chosen = cameras.filter((c) => !left.has(c.id)).map((c) => c.id)
  const include = (id: string, on: boolean): void => {
    const next = new Set(left)
    if (on) next.delete(id)
    else next.add(id)
    setLeft(next)
  }
  return (
    <Group title={t(M.gige)} testId="settings-gige" sectionRef={ref}>
      <Row label={t(M.gigeOn)} hint={stopped ? t(M.gigeStopped, { error: stopped }) : state.error || t(cameras.length === 0 ? M.gigeNoCameras : M.gigeOnHint)}>
        <Switch
          testId="setting-gige"
          checked={!off}
          disabled={off && (chosen.length === 0 || !adapter)}
          onChange={(on) => (on ? void session.start(chosen, { adapter, separate, first: separate ? first.trim() : '' }) : session.stop())}
        />
      </Row>
      <Row label={t(M.gigeAdapter)} hint={t(M.gigeAdapterHint)}>
        <select className="setting-select" data-testid="setting-gige-adapter" value={adapter} disabled={!off} onChange={(e) => setAdapter(e.target.value)}>
          {adapters.map((a) => (
            <option key={a.ip} value={a.ip}>
              {`${a.name} (${a.ip})`}
            </option>
          ))}
        </select>
      </Row>
      {cameras.length > 1 && (
        <Row label={t(M.gigeAddresses)} hint={t(separate ? M.gigeSeparateHint : M.gigeSharedHint)}>
          <select className="setting-select" data-testid="setting-gige-addresses" value={separate ? 'separate' : 'shared'} disabled={!off} onChange={(e) => setSeparate(e.target.value === 'separate')}>
            <option value="shared">{t(M.gigeShared)}</option>
            <option value="separate">{t(M.gigeSeparate)}</option>
          </select>
        </Row>
      )}
      {cameras.length > 1 && separate && (
        <Row label={t(M.gigeFirst)} hint={t(M.gigeFirstHint)}>
          <input
            className="setting-input"
            data-testid="setting-gige-first"
            type="text"
            maxLength={15}
            placeholder={t(M.gigeFirstAny)}
            value={first}
            disabled={!off}
            onChange={(e) => setFirst(e.target.value)}
            onKeyDown={keepKeys}
          />
        </Row>
      )}
      {cameras.map((c) => {
        const at = state.cameras.findIndex((o) => o.id === c.id)
        const now = state.cameras[at]
        const several = !state.options.separate && state.cameras.length > 1
        const hint = now ? gigeStatus(now, several ? at : null) : t(left.has(c.id) || !off ? M.gigeLeftOut : M.gigeIncluded)
        return (
          <Row key={c.id} label={c.name} hint={hint} warn={now?.slow}>
            <Switch testId={`setting-gige-camera-${c.id}`} checked={off ? !left.has(c.id) : now !== undefined} disabled={!off} onChange={(on) => include(c.id, on)} />
          </Row>
        )
      })}
    </Group>
  )
}

export function ConnectionsCategory(): ReactElement {
  const cameras = gigeCameras()
  return (
    <>
      <AgentConnectionsGroup />
      <LiveLinkGroup />
      {cameras && <NetworkCamerasGroup session={cameras} />}
    </>
  )
}
