import { useEffect, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Settings as Cog, Download, Upload, RefreshCw, LogOut, Cloud, CloudOff, Trash2 } from 'lucide-react'
import { db } from '../data/db'
import { indexStatus, loadIndex } from '../api/tcgdex'
import { useSettings } from '../store/settings'
import { exportJson, importJson } from '../store/collection'
import { signIn, signUp, signOut, setPassword, supabase, syncNow, useAuth } from '../sync/supabase'
import { Stepper, Switch, Title, TitleBar, toast } from '../components/ui'
import { useNavigate } from 'react-router-dom'
import { fmtAud } from '../utils/price'
import { BUILD, applyUpdate, checkForUpdate, forceRefresh, isNewer, usePwa } from '../pwa'
import { sendCompanion, companionConnected } from '../sync/companion'
import { baseReport } from '../utils/perfLog'

function VersionSection() {
  const nav = useNavigate()
  const pwa = usePwa()
  const available = pwa.updateReady || isNewer(pwa.live)
  useEffect(() => { void checkForUpdate() }, [])
  const check = async () => {
    const r = await checkForUpdate()
    toast(r === 'available' ? 'Update available' : r === 'current' ? 'Up to date' : 'Offline')
  }
  const built = new Date(BUILD.time)
  return (
    <section>
      <Title small tone={available ? 'value' : 'grey'}>Version</Title>
      <div className="setting">
        <div>
          <div className="setting__label">Bind {BUILD.version} <span className="mono muted" style={{ fontWeight: 600 }}>{BUILD.id}</span></div>
          <div className="setting__sub">
            {built.toLocaleDateString([], { day: 'numeric', month: 'short' })} {built.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            {pwa.live && isNewer(pwa.live) && <> · live <span className="mono">{pwa.live.id}</span> ({pwa.live.version})</>}
            {pwa.offline && ' · offline'}
          </div>
        </div>
        <div className="row">
          {available ? (
            <button className="btn btn--sm" style={{ background: 'var(--value)', color: 'var(--value-ink)' }} onClick={applyUpdate}><Download size={14} /> Update</button>
          ) : (
            <button className="iconbtn" onClick={check} disabled={pwa.checking} aria-label="Check for updates"><RefreshCw size={18} className={pwa.checking ? 'spin' : ''} /></button>
          )}
        </div>
      </div>
      <div className="setting">
        <div><div className="setting__label">Force refresh</div><div className="setting__sub">Clears the app cache and reloads</div></div>
        <button className="btn btn--sm btn--ghost" onClick={forceRefresh}>Refresh</button>
      </div>
      <div className="setting">
        <div><div className="setting__label">Scanner test bench</div><div className="setting__sub">Reads each test card five times and sends every read with its picture to the Desk; nothing is added to the collection</div></div>
        <button className="btn btn--sm btn--accent" onClick={() => nav('/bench')}>Open</button>
      </div>
      <div className="setting">
        <div><div className="setting__label">Send report to Desk</div><div className="setting__sub">Frame rate log and scan timings from this session (the camera screen's debug view sends more)</div></div>
        <button className="btn btn--sm btn--ghost" onClick={() => { sendCompanion({ type: 'report', report: { ...baseReport(BUILD), id: Math.random().toString(36).slice(2, 8), source: 'settings' } }); toast(companionConnected() ? 'Sent to Desk' : 'Sent locally') }}>Send</button>
      </div>
    </section>
  )
}

export default function Settings() {
  const s = useSettings()
  const syncWarn = useLiveQuery(async () => (await db.meta.get('syncWarn'))?.value as string | undefined, [])
  const auth = useAuth()
  const [idx, setIdx] = useState<{ count: number; at: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [email, setEmail] = useState('')
  const [pw, setPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [showKeys, setShowKeys] = useState(false)
  const counts = useLiveQuery(async () => ({
    owned: (await db.owned.filter((o) => !o.deleted).toArray()).reduce((n, o) => n + o.qty, 0),
    artists: await db.artists.count(),
    scans: await db.scans.count(),
  }), [])

  useEffect(() => { void indexStatus().then(setIdx) }, [])

  const refreshIndex = async () => {
    setBusy(true)
    try { await loadIndex(true); setIdx(await indexStatus()); toast('Card index updated') } catch { toast('Offline') } finally { setBusy(false) }
  }
  const doExport = async () => {
    const blob = new Blob([await exportJson()], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `bind-backup-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
  }
  const doImport = async (f: File | undefined) => {
    if (!f) return
    try { await importJson(await f.text()); toast('Imported') } catch { toast('Bad file') }
  }
  const doSignIn = async () => {
    setBusy(true)
    try { await signIn(email.trim(), pw); toast('Signed in') } catch (e: any) { toast(e.message ?? 'Sign-in failed') } finally { setBusy(false) }
  }
  const doSetPassword = async () => {
    if (!window.confirm(`Set a new password for ${auth.session?.user.email}? Sign in with it on the other device.`)) return
    setBusy(true)
    try { await setPassword(newPw); setNewPw(''); toast('Password changed') } catch (e: any) { toast(e.message ?? 'Could not change the password') } finally { setBusy(false) }
  }
  const doSignUp = async () => {
    if (!window.confirm(`Create a new account for ${email.trim()}? Use Sign in if you already have one.`)) return
    setBusy(true)
    try { await signUp(email.trim(), pw); toast('Account created and signed in') } catch (e: any) { toast(e.message ?? 'Could not create the account') } finally { setBusy(false) }
  }
  const wipe = async () => {
    if (!confirm('Delete every scan and owned card on this device? Artists and binder stay.')) return
    await db.owned.clear(); await db.scans.clear()
    toast('Cleared')
  }

  const configured = !!supabase()

  return (
    <div className="screen">
      <TitleBar><Title icon={<Cog size={20} strokeWidth={3} />}>Setup</Title></TitleBar>

      <div className="stack" style={{ gap: 28, maxWidth: 720 }}>
        <VersionSection />
        <section>
          <Title small tone="grey">Scanning</Title>
          <div className="setting">
            <div><div className="setting__label">High value</div><div className="setting__sub">Alert at or above</div></div>
            <Stepper value={s.highValueAud} onChange={(v) => s.set({ highValueAud: v })} min={1} max={5000} step={s.highValueAud >= 50 ? 10 : 1} format={fmtAud} />
          </div>
          <div className="setting">
            <div><div className="setting__label">Page capacity</div><div className="setting__sub">Cards per binder page</div></div>
            <Stepper value={s.pageCapacity} onChange={(v) => s.set({ pageCapacity: v })} min={1} max={36} />
          </div>
          <div className="setting">
            <div><div className="setting__label">Ask finish</div><div className="setting__sub">When the foil read is unsure</div></div>
            <Switch on={s.askFinish} onChange={(v) => s.set({ askFinish: v })} />
          </div>
          <div className="setting">
            <div><div className="setting__label">Expect Japanese cards</div><div className="setting__sub">A Japanese print with the right number wins even when its set code cannot be read (also the JP button on the camera)</div></div>
            <Switch on={s.japanese} onChange={(v) => s.set({ japanese: v })} />
          </div>
          <div className="setting">
            <div><div className="setting__label">Effects</div><div className="setting__sub">Confetti and animations on a scan</div></div>
            <Switch on={s.effects} onChange={(v) => s.set({ effects: v })} />
          </div>
          <div className="setting"><div className="setting__label">Sound</div><Switch on={s.sound} onChange={(v) => s.set({ sound: v })} /></div>
          <div className="setting"><div className="setting__label">Haptics</div><Switch on={s.haptics} onChange={(v) => s.set({ haptics: v })} /></div>
        </section>

        <section>
          <Title small tone="grey">Desk</Title>
          <div className="setting">
            <div><div className="setting__label">Open artist page</div><div className="setting__sub">artofpkm.com on new artist</div></div>
            <Switch on={s.autoOpenArtist} onChange={(v) => s.set({ autoOpenArtist: v })} />
          </div>
          <div className="setting">
            <div><div className="setting__label">Open price page</div><div className="setting__sub">TCGplayer on high value</div></div>
            <Switch on={s.autoOpenPrice} onChange={(v) => s.set({ autoOpenPrice: v })} />
          </div>
        </section>

        <section>
          <Title small tone="grey" icon={configured ? <Cloud size={14} /> : <CloudOff size={14} />}>Cloud</Title>
          {!configured && (
            <div className="setting" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <div className="setting__sub">Paste the Supabase project URL and anon key to sync phone and desk.</div>
              <input className="input" placeholder="https://xxxx.supabase.co" value={s.supabaseUrl} onChange={(e) => s.set({ supabaseUrl: e.target.value.trim() })} />
              <input className="input" placeholder="anon key" type={showKeys ? 'text' : 'password'} value={s.supabaseKey} onChange={(e) => s.set({ supabaseKey: e.target.value.trim() })} onFocus={() => setShowKeys(true)} />
            </div>
          )}
          {configured && !auth.session && (
            <div className="setting" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <input className="input" placeholder="Email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
              <input className="input" placeholder="Password" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
              <button className="btn btn--accent" onClick={doSignIn} disabled={busy || !email || pw.length < 6}>Sign in</button>
              <button className="btn btn--ghost" onClick={doSignUp} disabled={busy || !email || pw.length < 6}>Create account</button>
              <div className="setting__sub">Use the same account on the phone and the desk; the Desk link is per account.</div>
            </div>
          )}
          {auth.session && (
            <>
              <div className="setting">
                <div><div className="setting__label">{auth.session.user.email}</div><div className="setting__sub">{auth.error ? auth.error : syncWarn ? syncWarn : auth.lastSync ? `Synced ${new Date(auth.lastSync).toLocaleTimeString()}` : 'Not synced yet'}</div></div>
                <div className="row">
                  <button className="iconbtn" onClick={() => syncNow()} disabled={auth.syncing}><RefreshCw size={18} className={auth.syncing ? 'spin' : ''} /></button>
                  <button className="iconbtn iconbtn--ghost" onClick={() => signOut()}><LogOut size={18} /></button>
                </div>
              </div>
              <div className="setting" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                <input className="input" placeholder="New password (for signing in elsewhere)" type="password" autoComplete="new-password" value={newPw} onChange={(e) => setNewPw(e.target.value)} />
                <button className="btn btn--ghost" onClick={doSetPassword} disabled={busy || newPw.length < 6}>Set a new password</button>
              </div>
            </>
          )}
          {configured && (
            <div className="setting">
              <div className="setting__sub">Project</div>
              <button className="btn btn--sm btn--ghost" onClick={() => s.set({ supabaseUrl: '', supabaseKey: '' })}>Change</button>
            </div>
          )}
        </section>

        <section>
          <Title small tone="grey">Data</Title>
          <div className="setting">
            <div><div className="setting__label">Card index</div><div className="setting__sub">{idx ? `${idx.count.toLocaleString()} cards · ${new Date(idx.at).toLocaleDateString()}` : 'Not downloaded'}</div></div>
            <button className="iconbtn" onClick={refreshIndex} disabled={busy}><RefreshCw size={18} className={busy ? 'spin' : ''} /></button>
          </div>
          <div className="setting">
            <div><div className="setting__label">Backup</div><div className="setting__sub">{counts ? `${counts.owned} cards · ${counts.artists} artists · ${counts.scans} scans` : ''}</div></div>
            <div className="row">
              <button className="iconbtn" onClick={doExport} aria-label="Export"><Download size={18} /></button>
              <label className="iconbtn" aria-label="Import"><Upload size={18} /><input type="file" accept="application/json" hidden onChange={(e) => doImport(e.target.files?.[0])} /></label>
            </div>
          </div>
          <div className="setting">
            <div><div className="setting__label">Clear cards</div><div className="setting__sub">Keeps artists and binder</div></div>
            <button className="iconbtn iconbtn--danger" onClick={wipe}><Trash2 size={18} /></button>
          </div>
        </section>

        <div className="muted" style={{ fontSize: 'var(--fs-xs)', textAlign: 'center' }}>Prices TCGplayer / Cardmarket via TCGdex</div>
      </div>
    </div>
  )
}
