import { defineMessages, t } from '../../core/i18n'
import type { EditorStore } from '../store/store'
import type { GigeCameraState, GigeNotice } from './gigeCamera'

const M = defineMessages('cameraNotices', {
  slow: { one: 'A network camera is slower than its frame rate', other: '{n} network cameras are slower than their frame rate' },
  slowOne: '{name} sends {fps} of {target} pictures a second.',
  slowMore: '{name} sends {fps} of {target} pictures a second, the slowest of them.',
  slowAdvice: 'This computer or the network does not keep up. Lower the resolution or the frame rate, use a format with fewer bytes such as Mono8, or turn cameras off.',
  address: { one: 'A camera needs an address on the network', other: '{n} cameras need an address on the network' },
  addressAdvice: 'The network adapter has too few addresses for them. The system asks for an administrator to add more. The other cameras are on the network.',
  open: 'Open Settings',
})

/** Tell the person about network cameras that stay below their frame rate, or that wait for an address. */
export function showCameraNotice(store: Pick<EditorStore, 'showCameraNotice' | 'dismissCameraNotice'>, notice: GigeNotice | null): void {
  if (!notice) return store.dismissCameraNotice()
  const { why, cameras } = notice
  const n = cameras.length
  const action = { label: t(M.open), command: 'view.settings' }
  if (why === 'address') return store.showCameraNotice(t(M.address, { count: n, n }), t(M.addressAdvice), action)
  const share = (c: GigeCameraState): number => (c.fps ?? 0) / (c.target ?? 1)
  const worst = cameras.reduce((a, b) => (share(b) < share(a) ? b : a))
  const said = t(n === 1 ? M.slowOne : M.slowMore, { name: worst.name, fps: (worst.fps ?? 0).toFixed(1), target: (worst.target ?? 0).toFixed(1) })
  store.showCameraNotice(t(M.slow, { count: n, n }), `${said} ${t(M.slowAdvice)}`, action)
}
