/**
 * The `directory.browser` Factory contract of DSH 0.3.0-rc.3's web
 * composition. The adaptive directory-picker plugin owns the definition and
 * selects its browse or native provider; this plugin only renders it through
 * the framework `renderFactorySlot` seat, so only the caller-side input props
 * are declared here (the injected routing face stays private to the owner).
 */
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    'directory.browser': {
      scope: 'root'
      props: DirectoryFlowOwnerProps
    }
  }
}
