import { spawn, type ChildProcess } from 'node:child_process'
import { unwatchFile, watchFile } from 'node:fs'
import process from 'node:process'
import type { ProcessSupervisor, UnexpectedExitHandler } from './process-supervisor.ts'
import { signalProcessTree, useProcessGroups } from './process-tree.ts'

interface ElectronControllerOptions {
  appDir: string
  electronBinary: string
  electronEntryPath: string
  electronEntryWatchIntervalMs: number
  electronShutdownGraceMs: number
  log: (message: string) => void
  onStopped: () => void
  onUnexpectedExit: UnexpectedExitHandler
  supervisor: ProcessSupervisor
}

export class ElectronController {
  #appDir
  #devServerUrl = ''
  #electronBinary
  #electronEntryPath
  #electronEntryWatchIntervalMs
  #electronProcess: ChildProcess | null = null
  #electronShutdownGraceMs
  #log
  #onStopped
  #onUnexpectedExit
  #restartAfterExit = false
  #restartTimer: NodeJS.Timeout | null = null
  #supervisor
  #lastKnownElectronEntryMtimeMs = 0

  constructor({
    appDir,
    electronBinary,
    electronEntryPath,
    electronEntryWatchIntervalMs,
    electronShutdownGraceMs,
    log,
    onStopped,
    onUnexpectedExit,
    supervisor,
  }: ElectronControllerOptions) {
    this.#appDir = appDir
    this.#electronBinary = electronBinary
    this.#electronEntryPath = electronEntryPath
    this.#electronEntryWatchIntervalMs = electronEntryWatchIntervalMs
    this.#electronShutdownGraceMs = electronShutdownGraceMs
    this.#log = log
    this.#onStopped = onStopped
    this.#onUnexpectedExit = onUnexpectedExit
    this.#supervisor = supervisor
  }

  setDevServerUrl(url: string) {
    this.#devServerUrl = url
  }

  setElectronEntryMtime(mtimeMs: number) {
    this.#lastKnownElectronEntryMtimeMs = mtimeMs
  }

  watchElectronEntry() {
    watchFile(this.#electronEntryPath, { interval: this.#electronEntryWatchIntervalMs }, (current) => {
      if (
        this.#supervisor.isShuttingDown ||
        current.mtimeMs === 0 ||
        current.mtimeMs <= this.#lastKnownElectronEntryMtimeMs
      ) {
        return
      }

      this.#lastKnownElectronEntryMtimeMs = current.mtimeMs
      this.#scheduleRestart()
    })
  }

  stopWatching() {
    if (this.#restartTimer !== null) {
      clearTimeout(this.#restartTimer)
      this.#restartTimer = null
    }

    unwatchFile(this.#electronEntryPath)
  }

  start() {
    const childProcess = spawn(this.#electronBinary, ['.'], {
      cwd: this.#appDir,
      detached: useProcessGroups,
      stdio: 'inherit',
      env: {
        ...process.env,
        VITE_DEV_SERVER_URL: this.#devServerUrl,
      },
    })

    this.#electronProcess = childProcess
    this.#supervisor.register(childProcess)

    childProcess.on('error', (error) => {
      this.#onUnexpectedExit('Failed to start Electron.', error)
    })

    childProcess.on('exit', (code, signal) => {
      this.#supervisor.unregister(childProcess)
      this.#handleExit(childProcess, code, signal)
    })
  }

  #handleExit(childProcess: ChildProcess, code: number | null, signal: NodeJS.Signals | null) {
    const shouldRestart = this.#restartAfterExit
    this.#restartAfterExit = false

    if (this.#electronProcess === childProcess) {
      this.#electronProcess = null
    }

    if (this.#supervisor.isShuttingDown) {
      return
    }

    if (shouldRestart) {
      this.#log('Restarting Electron after bundle rebuild.')
      this.start()
      return
    }

    if (code === 0 || signal === 'SIGTERM') {
      this.#log('Electron exited. Stopping dev workflow.')
      this.#onStopped()
      return
    }

    this.#onUnexpectedExit('Electron exited unexpectedly.', code ?? 1)
  }

  #scheduleRestart() {
    if (this.#supervisor.isShuttingDown || this.#electronProcess === null) {
      return
    }

    if (this.#restartTimer !== null) {
      clearTimeout(this.#restartTimer)
    }

    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null
      this.#restart()
    }, 150)
  }

  #restart() {
    if (this.#supervisor.isShuttingDown) {
      return
    }

    const currentProcess = this.#electronProcess
    if (currentProcess === null) {
      this.start()
      return
    }

    if (this.#restartAfterExit) {
      return
    }

    this.#restartAfterExit = true
    signalProcessTree(currentProcess, 'SIGTERM')

    setTimeout(() => {
      if (this.#electronProcess === currentProcess) {
        signalProcessTree(currentProcess, 'SIGKILL')
      }
    }, this.#electronShutdownGraceMs).unref()
  }
}
