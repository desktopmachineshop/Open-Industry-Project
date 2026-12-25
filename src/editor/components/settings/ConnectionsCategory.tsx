import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { partDisplayName } from '../../../core/parts/partDisplayName'
import { getPackage } from '../../../core/parts/partRegistry'
import { cameraId, resolveCamera } from '../../../core/parts/partCamera'
import type { PartInstance } from '../../../core/types'
import { rtspAddress } from '../../links/liveCameras'
import { liveLinkApi, onLiveLinkReveal, takeLiveLinkReveal, type LiveLinkState } from '../../links/liveLink'
import { agentDoorApi, onAgentDoorReveal, takeAgentDoorReveal, type AgentDoorState } from '../../agent/desktopAgent'
import { defineMessages, t } from '../../../core/i18n'
import { CopyButton, Group, Row, SM, Switch, useRevealRequest } from './shared'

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
  return agentDoorApi() !== null || liveLinkApi() !== null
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

export function ConnectionsCategory({ parts }: { parts: readonly PartInstance[] }): ReactElement {
  return (
    <>
      <AgentConnectionsGroup />
      <LiveLinkGroup parts={parts} />
    </>
  )
}
