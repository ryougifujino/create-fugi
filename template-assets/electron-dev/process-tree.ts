import type { ChildProcess } from 'node:child_process'
import process from 'node:process'

export const useProcessGroups = process.platform !== 'win32'

export function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.pid === undefined) return

  if (useProcessGroups) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }

  if (child.exitCode === null && child.signalCode === null) {
    child.kill(signal)
  }
}
