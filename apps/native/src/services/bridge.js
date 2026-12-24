// Runs before the editor on the private native origin. No listener starts at boot.
;(() => {
  const native = window.__oipNative
  if (!native || window.top !== window || native.bench) return
  const endpoint = '/__native/' + native.token + '/services'
  const peers = new Map()
  const attempts = new Map()
  let approvals = Promise.resolve()
  let page
  const handlers = new Map()
  const on = (name) => (fn) => {
    if (!handlers.has(name)) handlers.set(name, new Set())
    const set = handlers.get(name)
    set.add(fn)
    return () => set.delete(fn)
  }
  const emit = (name, data) => {
    for (const fn of handlers.get(name) ?? []) fn(data)
  }
  const encode = (bytes) => {
    let text = ''
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
    return btoa(text)
  }
  // REAL sensor values keep their sign bit across the control channel.
  const negativeZero = JSON.rawJSON('-0.0')
  const pollValue = (_key, value) => Object.is(value, -0) ? negativeZero : value
  // Services of apps/native/src/services/clients.rs. Each answers a call with an event, since a PLC can take seconds.
  const clients = new Set(['eip', 'ads', 'opcua', 'opcuaServer', 'gige'])
  const post = async (op, data, session = page) => {
    const result = await fetch(endpoint, {
      method: 'POST', mode: 'same-origin', redirect: 'error', keepalive: op === 'close',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ page: session, op, data },
        op === 'poll' || op === 'pollTags' || clients.has(op) ? pollValue : undefined),
    })
    if (!result.ok) throw new Error('Native service request failed (' + result.status + ')')
    return result
  }
  const log = (e) => console.warn('[oip] native service', e)
  let ready
  let tools
  const connect = async session => {
    const reader = (await post('events')).body.pipeThrough(new TextDecoderStream()).getReader()
    const receive = async () => {
      let pending = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) throw new Error('Native services disconnected')
        const lines = (pending + value).split('\n')
        pending = lines.pop()
        for (const line of lines) {
          if (!line) continue
          const [name, data] = JSON.parse(line)
          if (session !== page) return
          if (name === 'connection') {
            if (data.open) peers.set(data.id, data)
            else peers.delete(data.id)
          }
          if (name === 'data') data.bytes = Uint8Array.from(atob(data.bytes), c => c.charCodeAt(0))
          emit(name, data)
        }
      }
    }
    receive().catch(err => {
      log(err)
      void reader.cancel().catch(log)
      void post('close', undefined, session).catch(log)
      if (session !== page) return
      ready = page = undefined
      queues.clear()
      attempts.clear()
      approvals = Promise.resolve()
      const closed = [...peers.values()]
      peers.clear()
      for (const peer of closed) emit('connection', { ...peer, open: false })
      emit('poll', null)
      for (const answer of answers.values()) answer({ error: 'not connected' })
      answers.clear()
      for (const link of servers) emit('opcua-stopped', { link })
      servers.clear()
      updateDoor(closedDoor())
      updateLink(closedLink())
    })
  }
  const ensureSession = () => {
    if (!ready) {
      page = crypto.randomUUID()
      ready = connect(page).catch(e => { ready = page = undefined; throw e })
    }
    return page
  }
  const request = async (op, data, session = ensureSession()) => {
    await ready
    if (!session || session !== page) throw new Error('Native service session closed')
    const result = await (await post(op, data, session)).json()
    if (session !== page) throw new Error('Native service session closed')
    return result
  }
  window.addEventListener('pagehide', () => {
    if (ready) void post('close').catch(log)
  }, { once: true })

  // Keep writes in order without blocking replies or other sockets behind a slow link.
  const queues = new Map()
  const send = (key, op, data) => {
    if (!ready) return
    const session = page
    const sent = (queues.get(key) ?? Promise.resolve()).then(() => {
      if (session === page) return request(op, data, session)
    })
    const step = sent.catch(log)
    queues.set(key, step)
    void step.then(() => { if (queues.get(key) === step) queues.delete(key) })
    if ((op === 'publish' && data.what === 'values') || clients.has(op)) return sent
  }
  const closedDoor = () => ({ enabled: false, url: 'http://127.0.0.1:5189/mcp' })
  let door = closedDoor()
  let enable
  const enabled = new Promise(resolve => { enable = resolve })
  const decode = (text) => Uint8Array.from(atob(text), c => c.charCodeAt(0))
  const decodeModel = (res) => {
    if (!res || typeof res !== 'object' || res.error) return res
    const out = { ...res }
    if (typeof out.bytes === 'string') out.bytes = decode(out.bytes)
    if (Array.isArray(out.files)) {
      out.files = out.files.map(f => ({ ...f, bytes: typeof f.bytes === 'string' ? decode(f.bytes) : f.bytes }))
    }
    return out
  }
  const updateDoor = state => {
    door = state
    if (state.enabled) enable()
    emit('door', state)
    return state
  }
  on('door')(state => {
    door = state
    if (state.enabled) enable()
  })
  // An agent's open_project or new_project reloads this page. Nothing else opens a session at boot, so the note
  // tells the reloaded page to connect. The host then says whether agent access is still on.
  const AGENT_RELOAD = 'oip-agent-reload'
  let shellCall
  on('shell')(({ id }) => {
    shellCall = id
    sessionStorage.setItem(AGENT_RELOAD, '1')
  })
  window.oipAgent = {
    whenEnabled: () => enabled,
    doorState: async () => door,
    setDoor: async on => {
      const state = await request('agent', on)
      if (state.enabled && tools) send('tools', 'tools', tools)
      return updateDoor(state)
    },
    onDoorChange: on('door'),
    serve: definitions => {
      tools = definitions
      if (ready) send('tools', 'tools', tools)
    },
    onCall: on('call'),
    onShell: on('shell'),
    reply: (id, value) => {
      if (id === shellCall && !(value.ok && value.text === 'reloading')) sessionStorage.removeItem(AGENT_RELOAD)
      if (ready) void request('reply', { id, value }).catch(log)
    },
    capture: rect => request('capture', { ...rect, scale: window.devicePixelRatio || 1 }),
    readModel: async path => decodeModel(await request('readModel', path)),
  }

  const closedLink = () => ({
    enabled: false, url: 'http://127.0.0.1:5190', token: '',
    allowed: { write: false, force: false, control: false, load: false },
    clients: [], connected: [], refused: [],
  })
  let link = closedLink()
  const updateLink = state => {
    emit('link', state)
    return state
  }
  on('link')(state => { link = state })
  const publish = what => value => send('publish', 'publish', { what, value })
  window.oipLiveLink = {
    linkState: async () => link,
    setLink: async on => updateLink(await request('link', on)),
    newToken: async () => updateLink(await request('rotate')),
    removeClient: async id => updateLink(await request('remove', id)),
    forgetRefused: async origin => updateLink(await request('forget', origin)),
    setAllowed: async (what, on) => updateLink(await request('allow', { what, on })),
    onLinkChange: on('link'),
    attach: publish('attach'), detach: publish('detach'),
    program: publish('program'), state: publish('state'), values: publish('values'), forced: publish('forced'),
    onWant: on('want'), onAsk: on('ask'),
    answer: ({ n, answer }) => {
      if (!ready) return
      const value = answer && answer.bytes instanceof Uint8Array
        ? { ...answer, bytes: encode(answer.bytes) }
        : answer
      void request('reply', { id: n, value }).catch(log)
    },
  }

  // Keep one native prompt outstanding even when several PLCs attach at once.
  // Cancelling a queued link removes it before the user sees its prompt.
  const start = op => opts => {
    const link = opts?.link ?? 0
    const attempt = {}
    attempts.set(link, attempt)
    const session = ensureSession()
    const reply = approvals.then(async () => {
      if (session !== page || attempts.get(link) !== attempt) return { error: 'Link cancelled', id: 0 }
      const result = await request(op, opts, session)
      return attempts.get(link) === attempt ? result : { error: 'Link cancelled', id: 0 }
    }).catch(e => ({ error: String(e), id: 0 }))
    approvals = reply
    return reply
  }
  const answers = new Map()
  const servers = new Set()
  let calls = 0
  on('answer')(({ n, value }) => {
    answers.get(n)?.(value)
    answers.delete(n)
  })
  // The calls of one link arrive in order. An answer does not hold up the next call.
  const client = (op, call) => opts => {
    const options = { ...opts, link: opts?.link ?? 0 }
    if (!ready && call !== 'open' && call !== 'adapters') return Promise.resolve({ error: 'not connected' })
    ensureSession()
    const n = ++calls
    const { promise, resolve } = Promise.withResolvers()
    answers.set(n, resolve)
    // A later call finds the link gone when this one fails.
    send(op + options.link, op, { call, n, options })?.catch(e => {
      answers.delete(n)
      resolve({ error: String(e) })
    })
    return promise
  }
  const closing = close => async opts => { await close(opts) }
  window.oipEip = {
    open: client('eip', 'open'), bind: client('eip', 'bind'), exchange: client('eip', 'exchange'),
    tags: client('eip', 'tags'), close: closing(client('eip', 'close')),
  }
  window.oipAds = {
    open: client('ads', 'open'), bind: client('ads', 'bind'), exchange: client('ads', 'exchange'),
    symbols: client('ads', 'symbols'), close: closing(client('ads', 'close')),
  }
  window.oipOpcUa = {
    connect: client('opcua', 'open'), browse: client('opcua', 'browse'), describe: client('opcua', 'describe'),
    exchange: client('opcua', 'exchange'), close: closing(client('opcua', 'close')),
    onClosed: on('opcua-closed'), onProgress: on('opcua-progress'),
  }
  const startServer = client('opcuaServer', 'open')
  const stopServer = client('opcuaServer', 'close')
  const updateServer = client('opcuaServer', 'update')
  window.oipOpcUaServer = {
    start: async opts => {
      const started = await startServer(opts)
      if (!started.error) servers.add(opts.link ?? 0)
      return started
    },
    define: client('opcuaServer', 'define'),
    update: opts => void updateServer(opts),
    stop: async opts => {
      servers.delete(opts?.link ?? 0)
      await stopServer(opts)
    },
    // A client's write of an array is one event with every element.
    onWrite: fn => on('opcua-write')(({ writes, link }) => { for (const write of writes) fn({ ...write, link }) }),
    onClients: on('opcua-clients'), onStopped: on('opcua-stopped'),
  }
  window.oipGige = {
    adapters: client('gige', 'adapters'), open: client('gige', 'open'), settings: client('gige', 'settings'),
    status: client('gige', 'status'), close: closing(client('gige', 'close')),
    // `draw` takes the key of a camera and answers with a picture, or rejects with the reason that there is none.
    onPicture: draw => on('picture')(({ n, key }) => {
      draw(key).then(
        ({ bytes, ...value }) => fetch(endpoint, {
          method: 'POST', mode: 'same-origin', redirect: 'error', body: bytes,
          headers: { 'X-OIP-Reply': JSON.stringify({ page, op: 'reply', data: { id: n, value } }) },
        }),
        e => request('reply', { id: n, value: { error: e instanceof Error ? e.message : String(e) } }),
      ).catch(log)
    }),
  }
  window.oipPlcIo = {
    listen: start('listen'), connect: start('connect'),
    poll: {
      start: start('poll'),
      latch: (id, tags) => send(id, 'pollTags', { id, tags }),
      onState: on('poll'),
    },
    close: async opts => {
      attempts.delete(opts?.link ?? 0)
      if (ready) await request('disconnect', opts ?? {}).catch(log)
    },
    onConnection: on('connection'), onData: on('data'),
    write: (id, bytes) => send(id, 'write', { id, bytes: encode(bytes) }),
    drop: id => send(id, 'drop', { id }),
  }

  if (sessionStorage.getItem(AGENT_RELOAD)) {
    sessionStorage.removeItem(AGENT_RELOAD)
    ensureSession()
    ready.catch(log)
  }
})()
