/**
 * 会话文件夹 —— 浏览器半区。
 *
 * 挂在 shell.overlay 插槽上：
 *   - 轮询 /session-folders/status，发现启动同步差异时弹出汇总确认框（立即同步 / 暂不处理）；
 *   - 显示宿主发来的操作提示（重名、非法字符、改名失败等），可关闭，15 秒后自动消失。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-folders-sync',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const API = '/session-folders'
    const POLL_MS = 2000
    const NOTICE_MS = 15000

    const rootStyle = {
      position: 'fixed',
      inset: 0,
      zIndex: 2000,
      pointerEvents: 'none',
      fontFamily: 'inherit',
      fontSize: 13,
      lineHeight: 1.5,
    }

    const backdropStyle = {
      position: 'fixed',
      inset: 0,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 16,
      background: 'rgba(0, 0, 0, 0.35)',
      pointerEvents: 'auto',
      zIndex: 2001,
    }

    const dialogStyle = {
      width: 'min(640px, 100%)',
      maxHeight: '80vh',
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
      padding: 16,
      borderRadius: 12,
      background: 'var(--dsw-alias-bg-overlay)',
      color: 'var(--dsw-alias-label-primary)',
      border: '1px solid var(--dsw-alias-border-l2)',
      boxShadow: '0 18px 50px rgba(0, 0, 0, 0.35)',
    }

    const titleStyle = {
      fontSize: 15,
      fontWeight: 600,
      color: 'var(--dsw-alias-label-primary)',
    }

    const introStyle = {
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 12,
    }

    const listStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: 4,
      overflowY: 'auto',
      maxHeight: '50vh',
      padding: 8,
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-layer-1)',
    }

    const footerStyle = {
      display: 'flex',
      justifyContent: 'flex-end',
      gap: 8,
      paddingTop: 2,
    }

    const noticesStyle = {
      position: 'fixed',
      top: 16,
      left: '50%',
      transform: 'translateX(-50%)',
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
      width: 'min(560px, calc(100vw - 32px))',
      pointerEvents: 'auto',
      zIndex: 2002,
    }

    const noticeStyle = {
      display: 'flex',
      alignItems: 'flex-start',
      gap: 8,
      padding: '10px 12px',
      borderRadius: 10,
      background: 'var(--dsw-alias-bg-overlay)',
      color: 'var(--dsw-alias-label-primary)',
      border: '1px solid var(--dsw-alias-border-l2)',
      boxShadow: '0 10px 30px rgba(0, 0, 0, 0.28)',
    }

    const closeStyle = {
      flex: '0 0 auto',
      border: 'none',
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary)',
      cursor: 'pointer',
      fontSize: 16,
      lineHeight: 1,
      padding: '0 2px',
    }

    function badgeStyle(conflict) {
      return {
        flex: '0 0 auto',
        marginTop: 1,
        padding: '1px 6px',
        borderRadius: 999,
        fontSize: 11,
        border: '1px solid currentColor',
        color: conflict
          ? 'var(--dsw-alias-state-warn-primary)'
          : 'var(--dsw-alias-brand-primary)',
      }
    }

    function buttonStyle(primary) {
      return {
        padding: '6px 14px',
        borderRadius: 8,
        fontSize: 13,
        cursor: 'pointer',
        color: primary ? '#fff' : 'var(--dsw-alias-label-primary)',
        background: primary ? 'var(--dsw-alias-brand-primary)' : 'transparent',
        border: primary ? 'none' : '1px solid var(--dsw-alias-border-l2)',
      }
    }

    function SessionFoldersOverlay() {
      const [sync, setSync] = React.useState(null)
      const [notices, setNotices] = React.useState([])
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        let alive = true
        let timer = null
        const poll = async () => {
          try {
            const res = await fetch(`${API}/status`, { credentials: 'same-origin' })
            if (!res.ok) return
            const data = await res.json()
            if (!alive || !data || !data.ok) return
            setSync(data.sync || null)
            const incoming = Array.isArray(data.notices) ? data.notices : []
            if (incoming.length > 0) {
              setNotices((prev) => {
                const seen = new Set(prev.map(item => item.seq))
                const added = incoming.filter(item => item && typeof item.seq === 'number' && !seen.has(item.seq))
                if (added.length === 0) return prev
                return [...prev, ...added]
              })
            }
          } catch {
            /* 轮询失败静默忽略，下次再试 */
          }
        }
        poll()
        timer = setInterval(poll, POLL_MS)
        return () => {
          alive = false
          if (timer !== null) clearInterval(timer)
        }
      }, [])

      const ackNotice = React.useCallback((seq) => {
        setNotices(prev => prev.filter(item => item.seq !== seq))
        fetch(`${API}/notices/ack`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ seq }),
        }).catch(() => {})
      }, [])

      React.useEffect(() => {
        if (notices.length === 0) return undefined
        const timers = notices.map(item => setTimeout(() => ackNotice(item.seq), NOTICE_MS))
        return () => {
          for (const timer of timers) clearTimeout(timer)
        }
      }, [notices, ackNotice])

      const decide = async (accept) => {
        if (!sync || busy) return
        setBusy(true)
        try {
          const res = await fetch(`${API}/sync`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: sync.id, accept }),
          })
          let data = null
          try {
            data = await res.json()
          } catch {
            data = null
          }
          if (res.status === 409 || !res.ok || !data || !data.ok) {
            setSync(null)
            return
          }
          setSync(null)
        } catch {
          /* 失败时保留弹窗，轮询下一轮仍可重试 */
        } finally {
          setBusy(false)
        }
      }

      if (!sync && notices.length === 0) return null

      const children = []
      if (sync) {
        const items = Array.isArray(sync.items) ? sync.items : []
        children.push(h('div', { key: 'backdrop', style: backdropStyle },
          h('div', {
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': '会话文件夹同步',
            style: dialogStyle,
          },
            h('div', { style: titleStyle }, '会话文件夹同步'),
            h('div', { style: introStyle }, '检测到会话名称与文件夹存在差异，是否立即同步？同步以会话名称为准，冲突项会保留并提示修改会话名。'),
            h('div', { style: listStyle },
              items.length === 0
                ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '没有需要同步的项目。')
                : items.map(item => h('div', {
                  key: item.itemId,
                  style: { display: 'flex', alignItems: 'flex-start', gap: 8, padding: '4px 2px' },
                },
                  h('span', { style: badgeStyle(item.kind === 'conflict') }, item.kind === 'conflict' ? '需处理' : '同步'),
                  h('span', { style: { flex: 1, minWidth: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, item.message),
                )),
            ),
            h('div', { style: footerStyle },
              h('button', {
                type: 'button',
                disabled: busy,
                onClick: () => { void decide(false) },
                style: { ...buttonStyle(false), opacity: busy ? 0.5 : 1 },
              }, '暂不处理'),
              h('button', {
                type: 'button',
                disabled: busy,
                onClick: () => { void decide(true) },
                style: { ...buttonStyle(true), opacity: busy ? 0.5 : 1 },
              }, busy ? '正在同步…' : '立即同步'),
            ),
          ),
        ))
      }

      if (notices.length > 0) {
        children.push(h('div', { key: 'notices', style: noticesStyle },
          notices.map(item => h('div', { key: item.seq, style: noticeStyle },
            h('div', { style: { flex: 1, minWidth: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, item.text),
            h('button', {
              type: 'button',
              'aria-label': '关闭提示',
              onClick: () => ackNotice(item.seq),
              style: closeStyle,
            }, '×'),
          )),
        ))
      }

      return h('div', { style: rootStyle }, children)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-folders-overlay',
          order: 60,
        }, SessionFoldersOverlay))
      },
    }
  },
})
