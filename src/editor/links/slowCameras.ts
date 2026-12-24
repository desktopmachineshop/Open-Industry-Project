import { defineMessages, t } from '../../core/i18n'
import type { EditorStore } from '../store/store'
import type { GigeCameraState } from './gigeCamera'

const M = defineMessages('slowCameras', {
  title: { one: 'A network camera is slower than its frame rate', other: '{n} network cameras are slower than their frame rate' },
  one: '{name} sends {fps} of {target} pictures a second.',
  more: '{name} sends {fps} of {target} pictures a second, the slowest of them.',
  advice: 'This computer or the network does not keep up. Lower the resolution or the frame rate, use a format with fewer bytes such as Mono8, or turn cameras off.',
  open: 'Open Settings',
})

/** Warn about network cameras that stay below the frame rate they were asked for. */
export function showSlowCameras(store: Pick<EditorStore, 'showCameraNotice'>, cameras: readonly GigeCameraState[]): void {
  const share = (c: GigeCameraState): number => (c.fps ?? 0) / (c.target ?? 1)
  const worst = cameras.reduce((a, b) => (share(b) < share(a) ? b : a))
  const n = cameras.length
  const said = t(n === 1 ? M.one : M.more, { name: worst.name, fps: (worst.fps ?? 0).toFixed(1), target: (worst.target ?? 0).toFixed(1) })
  store.showCameraNotice(t(M.title, { count: n, n }), `${said} ${t(M.advice)}`, { label: t(M.open), command: 'view.settings' })
}
