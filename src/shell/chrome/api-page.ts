// ── The API page ─────────────────────────────────────────────────────────────
// Where the API (src/shell/api) is turned on, told where to listen, and given
// the SSH keys that may use it and what each may do. It is off, listens
// nowhere and knows no keys until someone says otherwise here; nothing a
// letter or the API itself can do changes these settings.

export interface ApiState {
  config: {
    enabled: boolean
    port: number
    interfaces: string[]
    keys: { name: string; line: string; fingerprint: string; permissions: string[]; added: number }[]
  }
  status: {
    listening: { iface: string; address: string; error: string | null }[]
    sessions: { name: string; address: string; since: number }[]
    activity: { at: number; who: string; what: string; outcome: string }[]
  }
  interfaces: { name: string; addresses: string[]; internal: boolean }[]
  permissions: Record<string, string>
  methods: Record<string, string>
  certPem: string | null
  fingerprint: string | null
  error?: string
}

export interface ApiPageDeps {
  shell: {
    apiState(): Promise<ApiState>
    apiSet(change: { enabled?: boolean; port?: number; interfaces?: string[] }): Promise<ApiState>
    apiKeyAdd(name: string, line: string): Promise<ApiState>
    apiKeyRemove(fingerprint: string): Promise<ApiState>
    apiKeyPermissions(fingerprint: string, permissions: string[]): Promise<ApiState>
    apiNewCertificate(): Promise<ApiState>
    onApiChanged(cb: () => void): () => void
  }
  confirm(title: string, text: string, action: string): Promise<boolean>
  notify(msg: string, tone: 'success' | 'danger' | 'neutral'): void
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text) e.textContent = text
  return e
}
const tid = <T extends HTMLElement>(e: T, id: string): T => (e.setAttribute('data-testid', id), e)
const host = (address: string): string => (address.includes(':') ? `[${address}]` : address)

export async function buildApiPage(deps: ApiPageDeps): Promise<{ root: HTMLElement; onClose: () => void }> {
  const { shell } = deps
  const root = el('section', 'sh-page')
  const page = tid(el('div', 'sh-page-inner sh-api'), 'api-page')
  const header = el('div', 'evm-modal-header')
  header.append(el('span', 'evm-modal-title', 'API'))
  const body = el('div', 'evm-modal-body')
  page.append(header, body)
  root.append(page)

  const section = (title: string, ...children: Node[]): HTMLElement => {
    const s = el('div', 'sh-api-section')
    s.append(el('h3', 'sh-section-title', title), ...children)
    return s
  }
  const copy = async (text: string, said: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      deps.notify(said, 'success')
    } catch {
      deps.notify('The clipboard refused it.', 'danger')
    }
  }
  /** Run a change, then show what came back. */
  const change = async (work: Promise<ApiState>): Promise<void> => {
    try {
      const next = await work
      if (next.error) return deps.notify(next.error, 'danger')
      paint(next)
    } catch (e) {
      deps.notify(String((e as Error).message ?? e), 'danger')
    }
  }

  // The parts that are redrawn as things happen, and the form that is not: a
  // repaint must not take a half-typed key away.
  const onOff = el('div')
  const where = el('div')
  const trust = el('div')
  const keys = el('div')
  const activity = el('div')

  const nameIn = tid(el('input', 'evm-input'), 'api-key-name')
  nameIn.placeholder = 'A name for it, e.g. Claude on the laptop'
  nameIn.maxLength = 60
  const lineIn = tid(el('textarea', 'evm-input sh-api-keyline'), 'api-key-line')
  lineIn.placeholder = 'ssh-ed25519 AAAA… (the one line in id_ed25519.pub)'
  lineIn.rows = 2
  lineIn.spellcheck = false
  const addBtn = tid(el('button', 'evm-btn evm-btn--primary evm-btn--sm', 'Add key'), 'api-key-add')
  addBtn.addEventListener('click', async () => {
    if (!lineIn.value.trim()) return deps.notify('Paste the public key first.', 'neutral')
    const next = await shell.apiKeyAdd(nameIn.value, lineIn.value)
    if (next.error) return deps.notify(next.error, 'danger')
    nameIn.value = ''
    lineIn.value = ''
    paint(next)
    deps.notify('Key added. It can do nothing until you tick what it may do.', 'success')
  })
  const addForm = el('div', 'sh-api-add')
  addForm.append(nameIn, lineIn, addBtn)

  function paint(s: ApiState): void {
    const { config, status } = s
    const outside = config.interfaces.filter((n) => !s.interfaces.find((i) => i.name === n)?.internal)

    // ── On or off ──
    const toggle = tid(el('button', `evm-btn ${config.enabled ? 'evm-btn--secondary' : 'evm-btn--primary'}`, config.enabled ? 'Turn the API off' : 'Turn the API on'), 'api-toggle')
    toggle.addEventListener('click', async () => {
      if (!config.enabled && outside.length > 0) {
        const yes = await deps.confirm(
          'Turn the API on?',
          `It will listen on ${outside.join(', ')}, where other computers can reach it. Only the keys listed here can sign in, and each can do only what is ticked for it.`,
          'Turn it on'
        )
        if (!yes) return
      }
      await change(shell.apiSet({ enabled: !config.enabled }))
    })
    const state = tid(el('p', 'sh-hint'), 'api-state')
    const up = status.listening.filter((l) => l.address && !l.error)
    state.textContent = !config.enabled
      ? 'Off. Nothing is listening.'
      : up.length > 0
        ? `On, listening at ${up.map((l) => `wss://${host(l.address)}:${config.port}`).join(' and ')}.`
        : config.interfaces.length === 0
          ? 'On, but no interface is ticked, so nothing is listening.'
          : 'On, but not listening yet (see below).'
    onOff.replaceChildren(
      el(
        'p',
        'sh-hint',
        'A WebSocket for programs: scripts and other tools can read this library, and do the things you allow, without the window. It is off unless you turn it on here.'
      ),
      state,
      toggle
    )

    // ── Where it listens ──
    const list = tid(el('div', 'sh-api-ifaces'), 'api-interfaces')
    for (const i of s.interfaces) {
      const row = el('label', 'sh-api-iface')
      const box = el('input')
      box.type = 'checkbox'
      box.checked = config.interfaces.includes(i.name)
      box.setAttribute('data-iface', i.name)
      box.addEventListener('change', async () => {
        const next = box.checked ? [...config.interfaces, i.name] : config.interfaces.filter((n) => n !== i.name)
        if (box.checked && config.enabled && !i.internal) {
          const yes = await deps.confirm('Listen here too?', `Other computers that can reach ${i.name} will be able to connect. Only the keys listed here can sign in.`, 'Listen')
          if (!yes) return void (box.checked = false)
        }
        await change(shell.apiSet({ interfaces: next }))
      })
      const bound = status.listening.filter((l) => l.iface === i.name)
      const problem = bound.find((l) => l.error)
      const what = el('span')
      what.append(
        el('span', 'sh-api-iface-name', i.name),
        el('span', 'sh-hint', ` ${i.addresses.join(', ') || 'no address right now'}${i.internal ? ' · this computer only' : ''}`)
      )
      row.append(box, what)
      if (problem && box.checked && config.enabled) row.append(el('span', 'evm-badge evm-badge--warning', problem.error ?? ''))
      list.append(row)
    }
    const port = tid(el('input', 'evm-input sh-api-port'), 'api-port')
    port.type = 'number'
    port.min = '1024'
    port.max = '65535'
    port.value = String(config.port)
    port.addEventListener('change', () => void change(shell.apiSet({ port: Number(port.value) })))
    const portRow = el('label', 'sh-api-portrow')
    portRow.append(el('span', '', 'Port'), port)
    where.replaceChildren(
      el('p', 'sh-hint', 'Tick each network interface to listen on. An interface that is not up yet (a VPN) is picked up within half a minute of appearing.'),
      list,
      portRow
    )

    // ── The certificate ──
    if (s.fingerprint && s.certPem) {
      const fp = tid(el('p', 'mono sh-api-fp', s.fingerprint), 'api-fingerprint')
      const copyFp = el('button', 'evm-btn evm-btn--secondary evm-btn--sm', 'Copy fingerprint')
      copyFp.addEventListener('click', () => void copy(s.fingerprint!, 'Fingerprint copied.'))
      const copyPem = tid(el('button', 'evm-btn evm-btn--secondary evm-btn--sm', 'Copy certificate'), 'api-copy-cert')
      copyPem.addEventListener('click', () => void copy(s.certPem!, 'Certificate copied. Give it to the client: it is what the client trusts.'))
      const renew = el('button', 'evm-btn evm-btn--ghost evm-btn--sm', 'Make a new one…')
      renew.addEventListener('click', async () => {
        if (await deps.confirm('Make a new certificate?', 'Every client has to be given the new one before it can connect again.', 'Make a new one')) {
          await change(shell.apiNewCertificate())
        }
      })
      const acts = el('div', 'sh-api-acts')
      acts.append(copyFp, copyPem, renew)
      trust.replaceChildren(
        el('p', 'sh-hint', 'Connections are encrypted with a certificate made on this computer. No authority vouches for it: a client trusts it because you gave it this certificate, or checked this fingerprint (SHA-256).'),
        fp,
        acts
      )
    } else {
      trust.replaceChildren(el('p', 'sh-hint', 'A certificate is made the first time the API is turned on.'))
    }

    // ── Keys ──
    const rows = tid(el('div', 'sh-api-keys'), 'api-keys')
    if (config.keys.length === 0) rows.append(el('p', 'sh-hint', 'No keys. Nobody can sign in.'))
    for (const k of config.keys) {
      const row = tid(el('div', 'sh-api-key'), 'api-key')
      row.setAttribute('data-fingerprint', k.fingerprint)
      const head = el('div', 'sh-api-key-head')
      const remove = el('button', 'evm-btn evm-btn--ghost evm-btn--sm', 'Remove')
      remove.addEventListener('click', async () => {
        if (await deps.confirm(`Remove ${k.name}?`, 'It is signed out at once and cannot sign in again.', 'Remove')) await change(shell.apiKeyRemove(k.fingerprint))
      })
      const online = status.sessions.filter((x) => x.name === k.name).length
      const who = el('div')
      who.append(el('span', 'sh-api-key-name', k.name), ...(online ? [el('span', 'evm-badge evm-badge--success', 'connected')] : []), el('div', 'mono sh-hint', k.fingerprint))
      head.append(who, remove)
      const perms = el('div', 'sh-api-perms')
      for (const [name, what] of Object.entries(s.permissions)) {
        const label = el('label', 'sh-api-perm')
        label.title = `Methods: ${Object.entries(s.methods).filter(([, p]) => p === name).map(([m]) => m).join(', ')}`
        const box = el('input')
        box.type = 'checkbox'
        box.checked = k.permissions.includes(name)
        box.setAttribute('data-permission', name)
        box.addEventListener('change', () => {
          const next = box.checked ? [...k.permissions, name] : k.permissions.filter((p) => p !== name)
          void change(shell.apiKeyPermissions(k.fingerprint, next))
        })
        const text = el('span')
        text.append(el('span', 'sh-api-perm-name', name), el('span', 'sh-hint', ` ${what}`))
        label.append(box, text)
        perms.append(label)
      }
      row.append(head, perms)
      rows.append(row)
    }
    keys.replaceChildren(
      el('p', 'sh-hint', 'A program signs in with an ed25519 SSH key. Add the PUBLIC half here; the private half stays with the program. A key can do only what is ticked for it, and nothing until something is.'),
      rows
    )

    // ── Activity ──
    const log = tid(el('div', 'sh-api-log mono'), 'api-activity')
    if (status.activity.length === 0) log.append(el('p', 'sh-hint', 'Nothing yet.'))
    for (const a of status.activity.slice(0, 30)) {
      const line = el('div', `sh-api-logline sh-api-log--${a.outcome}`)
      line.textContent = `${new Date(a.at).toLocaleTimeString()}  ${a.outcome.padEnd(7)} ${a.who}: ${a.what}`
      log.append(line)
    }
    activity.replaceChildren(el('p', 'sh-hint', 'The last things asked of the API, newest first. Kept in memory only.'), log)
  }

  body.append(section('', onOff), section('Where it listens', where), section('Certificate', trust), section('Keys', keys, el('h4', 'sh-api-sub', 'Add a key'), addForm), section('Activity', activity))
  paint(await shell.apiState())
  // Sign-ins and calls show as they happen. Not while a box in the page has
  // the keyboard: a repaint would take the port being typed.
  const stop = shell.onApiChanged(() => {
    if (document.activeElement instanceof HTMLInputElement && root.contains(document.activeElement) && document.activeElement.type === 'number') return
    void shell.apiState().then(paint)
  })
  return { root, onClose: stop }
}
