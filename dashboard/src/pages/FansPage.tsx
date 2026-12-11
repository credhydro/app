import { useEffect, useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { supabase } from '../lib/supabase'
import { useDeviceConfig, sendSettingsCommand, type CommandOutcome, type DeviceConfig } from '../hooks/useDeviceConfig'
import { Card, Field, NumberInput, SaveRow, diff } from '../components/FormBits'
import { formatTemp, tempUnit } from '../lib/units'

const BOOST_OPTIONS = [15, 30, 60, 120]
const OFF_OPTIONS = [30, 60, 120, 240]

function fmtMins(m: number): string {
  return m < 60 ? `${m} min` : `${m / 60} h`
}
function fmtTime(d: Date): string {
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

interface LastRun { datetime_utc: string; on_mins: number | null }

/** Most recent logged fan run (rows sync from the Pi hourly). */
function useLastFanRun(deviceId: string | null): LastRun | null {
  const [row, setRow] = useState<LastRun | null>(null)
  useEffect(() => {
    if (!deviceId) return
    let cancelled = false
    async function load() {
      const res = await supabase
        .from('fan')
        .select('datetime_utc, on_mins')
        .eq('device_id', deviceId)
        .order('datetime_utc', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (!cancelled && !res.error) setRow((res.data as LastRun | null) ?? null)
    }
    load()
    const id = setInterval(load, 5 * 60 * 1000)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [deviceId])
  return row
}

function useNow(): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30 * 1000)
    return () => clearInterval(id)
  }, [])
  return now
}

export function FansPage() {
  const { selectedDevice, selectedTrial } = useAuth()
  const { config, loading, error, refresh } = useDeviceConfig()
  const lastRun = useLastFanRun(selectedDevice)
  const now = useNow()

  if (!selectedDevice) return <Shell><p className="text-sm text-gray-500">No Argonaut assigned to your account yet.</p></Shell>
  if (!config) {
    return (
      <Shell>
        {error && <div className="text-sm text-red-500">{error}</div>}
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-sm text-amber-700">
          {loading ? 'Loading…' : 'Waiting for Argonaut to report its settings. This usually takes about a minute.'}
        </div>
      </Shell>
    )
  }

  const until = config.FAN_OVERRIDE_UNTIL ? new Date(config.FAN_OVERRIDE_UNTIL) : null
  const override = until && until.getTime() > now && config.FAN_OVERRIDE_MODE ? { mode: config.FAN_OVERRIDE_MODE, until } : null

  return (
    <Shell>
      <StatusCard config={config} override={override} now={now} lastRun={lastRun} />
      <OverrideCard deviceId={selectedDevice} trial={selectedTrial} override={override} onDone={refresh} />
      <ScheduleCard config={config} deviceId={selectedDevice} trial={selectedTrial} onDone={refresh} />
      <TriggersCard config={config} deviceId={selectedDevice} trial={selectedTrial} onDone={refresh} />
    </Shell>
  )
}

function hoursMode(c: DeviceConfig): 'lights' | 'custom' | 'all_day' {
  if (c.FAN_HOURS_MODE === 'lights' || c.FAN_HOURS_MODE === 'custom' || c.FAN_HOURS_MODE === 'all_day') return c.FAN_HOURS_MODE
  return c.FAN_LIGHTS_ON_ONLY === false ? 'all_day' : 'lights'
}

function hourLabel(h: number): string {
  return h === 0 ? '12AM' : h < 12 ? `${h}AM` : h === 12 ? '12PM' : `${h - 12}PM`
}

/** [22,23,0,1] -> "10PM – 2AM"; several blocks joined with commas. */
function describeHours(hours: number[]): string {
  const on = new Set(hours)
  if (on.size === 0) return 'no hours'
  if (on.size === 24) return 'all day'
  const blocks: string[] = []
  for (let h = 0; h < 24; h++) {
    if (on.has(h) && !on.has((h + 23) % 24)) {
      let end = h
      while (on.has((end + 1) % 24) && (end + 1) % 24 !== h) end = (end + 1) % 24
      blocks.push(`${hourLabel(h)} – ${hourLabel((end + 1) % 24)}`)
    }
  }
  return blocks.join(', ')
}

function scheduleText(c: DeviceConfig): string {
  const on = c.FAN_ON_MINS ?? 10
  const cycle = c.FAN_CYCLE_MINS ?? 60
  const mode = hoursMode(c)
  const unit = tempUnit(c)
  const triggers = [
    c.FAN_RH_TRIGGER_PCT != null && `humidity is above ${c.FAN_RH_TRIGGER_PCT}%`,
    c.FAN_TEMP_TRIGGER_C != null && `it's warmer than ${formatTemp(c.FAN_TEMP_TRIGGER_C, unit)}`,
  ].filter(Boolean)
  const also = triggers.length ? ` It also runs continuously, any hour, while ${triggers.join(' or ')}.` : ''
  if (on <= 0) return `The automatic fan cycle is turned off.${also}`
  const when = mode === 'all_day' || (mode === 'lights' && c.LIGHTS_INSTALLED === false)
    ? ', day and night'
    : mode === 'lights' ? ' while the grow lights are on' : ` during ${describeHours(c.FAN_ON_HOURS ?? [])}`
  if (on >= cycle) return `Runs continuously${when}.${also}`
  return `Runs ${on} min every ${cycle === 60 ? 'hour' : `${cycle} min`}${when}.${also}`
}

const REASONS: Record<string, string> = {
  duty_cycle: 'its cycle', continuous: 'set to run continuously', duty_cycle_disabled: 'cycle turned off',
  lights_off_hours: 'grow lights are off', lights_switched_off: 'grow lights switched off by hand',
  outside_fan_hours: 'outside its hours', trigger_humid: 'humid', trigger_hot: 'warm',
  override_on: 'boost', override_off: 'switched off by hand',
}

function StatusCard({ config, override, now, lastRun }: {
  config: DeviceConfig
  override: { mode: 'on' | 'off'; until: Date } | null
  now: number
  lastRun: LastRun | null
}) {
  const minsLeft = override ? Math.max(1, Math.ceil((override.until.getTime() - now) / 60000)) : 0
  return (
    <section className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <span className={`w-3 h-3 rounded-full ${override?.mode === 'on' ? 'bg-blue-400' : override?.mode === 'off' ? 'bg-amber-400' : 'bg-emerald-400'}`} />
        <span className="text-sm font-medium text-gray-700">
          {override
            ? `${override.mode === 'on' ? 'Boost — on' : 'Off'} until ${fmtTime(override.until)} (${minsLeft} min), then automatic`
            : 'Automatic'}
        </span>
      </div>
      <p className="text-sm text-gray-500">{scheduleText(config)}</p>
      {config.FAN_STATE && (
        <p className="text-xs text-gray-400">
          Argonaut's last decision: {config.FAN_STATE.on ? 'on' : 'off'} — {REASONS[config.FAN_STATE.reason] ?? config.FAN_STATE.reason}
          {config.FAN_STATE.reason === 'trigger_humid' && config.FAN_STATE.rh != null && ` (${Math.round(config.FAN_STATE.rh)}%)`}
          {config.FAN_STATE.reason === 'trigger_hot' && config.FAN_STATE.temp_c != null && ` (${formatTemp(config.FAN_STATE.temp_c, tempUnit(config))})`}
          {' · '}{new Date(config.FAN_STATE.updated_utc).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
        </p>
      )}
      {lastRun && (
        <p className="text-xs text-gray-400">
          Last recorded run: {new Date(lastRun.datetime_utc).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
          {lastRun.on_mins != null && ` · ${Math.round(lastRun.on_mins)} min`} (updates hourly)
        </p>
      )}
    </section>
  )
}

function OverrideCard({ deviceId, trial, override, onDone }: {
  deviceId: string
  trial: string | null
  override: { mode: 'on' | 'off'; until: Date } | null
  onDone: () => void
}) {
  const [boost, setBoost] = useState(30)
  const [off, setOff] = useState(60)
  const [outcome, setOutcome] = useState<CommandOutcome | null>(null)
  const waiting = outcome?.state === 'waiting'

  async function send(command: 'fan_override' | 'fan_auto', params: Record<string, unknown>) {
    await sendSettingsCommand(deviceId, command, params, trial, o => {
      setOutcome(o)
      if (o.state === 'completed') onDone()
    })
  }

  return (
    <Card title="Manual control">
      <p className="text-sm text-gray-500 -mt-1">Run the fan or switch it off for a while. It goes back to automatic by itself.</p>

      <Choice label="Run the fan for" options={BOOST_OPTIONS} value={boost} onChange={setBoost} color="blue" />
      <button
        onClick={() => send('fan_override', { mode: 'on', minutes: boost })}
        disabled={waiting}
        className="w-full py-2.5 rounded-xl text-sm font-medium bg-blue-500 hover:bg-blue-600 text-white disabled:opacity-40"
      >
        Boost for {fmtMins(boost)}
      </button>

      <Choice label="Turn the fan off for" options={OFF_OPTIONS} value={off} onChange={setOff} color="amber" />
      <button
        onClick={() => send('fan_override', { mode: 'off', minutes: off })}
        disabled={waiting}
        className="w-full py-2.5 rounded-xl text-sm font-medium bg-amber-500 hover:bg-amber-600 text-white disabled:opacity-40"
      >
        Off for {fmtMins(off)}
      </button>

      {override && (
        <button
          onClick={() => send('fan_auto', {})}
          disabled={waiting}
          className="w-full py-2.5 rounded-xl text-sm font-medium bg-emerald-500 hover:bg-emerald-600 text-white disabled:opacity-40"
        >
          Back to automatic now
        </button>
      )}

      {waiting && <p className="text-xs text-amber-600">Waiting for Argonaut. Usually under a minute.</p>}
      {outcome?.state === 'failed' && <p className="text-xs text-red-500">{outcome.message}</p>}
    </Card>
  )
}

function Choice({ label, options, value, onChange, color }: {
  label: string
  options: number[]
  value: number
  onChange: (v: number) => void
  color: 'blue' | 'amber'
}) {
  const active = color === 'blue' ? 'bg-blue-500 border-blue-500 text-white' : 'bg-amber-500 border-amber-500 text-white'
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-gray-600">{label}</span>
      <div className="grid grid-cols-4 gap-2">
        {options.map(m => (
          <button
            key={m}
            type="button"
            onClick={() => onChange(m)}
            aria-pressed={value === m}
            className={`py-2 rounded-xl text-sm font-medium border transition-colors ${
              value === m ? active : 'bg-white border-gray-200 text-gray-600 hover:border-gray-300'
            }`}
          >
            {fmtMins(m)}
          </button>
        ))}
      </div>
    </div>
  )
}

function ScheduleCard({ config, deviceId, trial, onDone }: {
  config: DeviceConfig
  deviceId: string
  trial: string | null
  onDone: () => void
}) {
  const initial = {
    FAN_ON_MINS: config.FAN_ON_MINS ?? 10,
    FAN_CYCLE_MINS: config.FAN_CYCLE_MINS ?? 60,
    FAN_HOURS_MODE: hoursMode(config),
    FAN_ON_HOURS: [...(config.FAN_ON_HOURS ?? config.LIGHTS_ON_PERIOD ?? [])].sort((a, b) => a - b),
    FAN_WATTS: config.FAN_WATTS ?? 25,
  }
  const [draft, setDraft] = useState(initial)
  const [outcome, setOutcome] = useState<CommandOutcome | null>(null)

  useEffect(() => {
    setDraft(initial)
  }, [config.FAN_ON_MINS, config.FAN_CYCLE_MINS, config.FAN_HOURS_MODE, config.FAN_LIGHTS_ON_ONLY,
      JSON.stringify(config.FAN_ON_HOURS), JSON.stringify(config.LIGHTS_ON_PERIOD), config.FAN_WATTS])

  const changes = diff(initial, draft)
  const valid =
    Number.isInteger(draft.FAN_ON_MINS) && draft.FAN_ON_MINS >= 0 &&
    Number.isInteger(draft.FAN_CYCLE_MINS) && draft.FAN_CYCLE_MINS >= 5 && draft.FAN_CYCLE_MINS <= 240 &&
    draft.FAN_ON_MINS <= draft.FAN_CYCLE_MINS &&
    draft.FAN_WATTS >= 0 && draft.FAN_WATTS <= 2000 &&
    (draft.FAN_HOURS_MODE !== 'custom' || draft.FAN_ON_HOURS.length > 0)
  const noLeds = config.LIGHTS_INSTALLED === false

  const toggleHour = (h: number) => setDraft(d => ({
    ...d, FAN_ON_HOURS: d.FAN_ON_HOURS.includes(h) ? d.FAN_ON_HOURS.filter(x => x !== h) : [...d.FAN_ON_HOURS, h].sort((a, b) => a - b),
  }))

  async function save() {
    // Hours only matter in custom mode; send them then so the unit keeps the grower's pick.
    const send = { ...changes }
    if (draft.FAN_HOURS_MODE === 'custom' && send.FAN_HOURS_MODE) send.FAN_ON_HOURS = draft.FAN_ON_HOURS
    await sendSettingsCommand(deviceId, 'update_grow_config', { changes: send }, trial, o => {
      setOutcome(o)
      if (o.state === 'completed') onDone()
    })
  }

  return (
    <Card title="Automatic cycle">
      <div className="grid grid-cols-2 gap-3">
        <Field label="Fan on (min)" hint="Set equal to the cycle to run continuously, 0 to stop the cycle.">
          <NumberInput value={draft.FAN_ON_MINS} step={1} onChange={v => setDraft({ ...draft, FAN_ON_MINS: v })} />
        </Field>
        <Field label="Every (min)" hint="Cycles start on the hour, e.g. 10 of 60 runs :00–:10.">
          <NumberInput value={draft.FAN_CYCLE_MINS} step={5} onChange={v => setDraft({ ...draft, FAN_CYCLE_MINS: v })} />
        </Field>
      </div>
      {draft.FAN_ON_MINS > draft.FAN_CYCLE_MINS && (
        <p className="text-xs text-red-500">"Fan on" can't be longer than the cycle.</p>
      )}

      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium text-gray-500">Run the cycle</span>
        <div className="grid grid-cols-3 gap-2">
          {([['lights', 'When the lights are on'], ['custom', 'My own hours'], ['all_day', 'All day']] as const).map(([k, label]) => (
            <button key={k} type="button" onClick={() => setDraft({ ...draft, FAN_HOURS_MODE: k })} aria-pressed={draft.FAN_HOURS_MODE === k}
              className={`py-2 px-2 rounded-xl text-xs font-medium border transition-colors ${
                draft.FAN_HOURS_MODE === k ? 'bg-emerald-600 border-emerald-600 text-white' : 'bg-white border-gray-200 text-gray-600 hover:border-gray-300'}`}>
              {label}
            </button>
          ))}
        </div>
        {draft.FAN_HOURS_MODE === 'lights' && (
          <p className="text-xs text-gray-400">
            {noLeds ? 'No grow lights are set up, so this runs all day.' : 'Follows the light schedule, and stays off while the lights are switched off by hand.'}
          </p>
        )}
        {draft.FAN_HOURS_MODE === 'custom' && (
          <>
            {[0, 12].map(start => (
              <div key={start}>
                <p className="text-xs text-gray-400 mb-1">{start === 0 ? 'AM' : 'PM'}</p>
                <div className="grid grid-cols-12 gap-1">
                  {Array.from({ length: 12 }, (_, i) => start + i).map(h => (
                    <button key={h} type="button" onClick={() => toggleHour(h)} aria-pressed={draft.FAN_ON_HOURS.includes(h)}
                      aria-label={hourLabel(h)}
                      className={`rounded py-2 text-xs font-medium transition-colors ${
                        draft.FAN_ON_HOURS.includes(h) ? 'bg-emerald-500 text-white' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'}`}>
                      {h % 12 === 0 ? 12 : h % 12}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            <p className="text-xs text-gray-400">
              {draft.FAN_ON_HOURS.length ? `Cycles during ${describeHours(draft.FAN_ON_HOURS)}.` : 'Tap the hours the fan should cycle.'}
              {' '}<button type="button" className="underline" onClick={() => setDraft({ ...draft, FAN_ON_HOURS: [...(config.LIGHTS_ON_PERIOD ?? [])].sort((a, b) => a - b) })}>Copy the light hours</button>
            </p>
          </>
        )}
      </div>

      <Field label="Fan power (W)" hint="Total for all fans. Used for energy cost.">
        <NumberInput value={draft.FAN_WATTS} step={1} onChange={v => setDraft({ ...draft, FAN_WATTS: v })} />
      </Field>

      <SaveRow disabled={Object.keys(changes).length === 0 || !valid || outcome?.state === 'waiting'} outcome={outcome} onSave={save} />
    </Card>
  )
}

/** Also run continuously while it's humid or warm -- for a circulation fan: dries leaves, evens out pockets. */
function TriggersCard({ config, deviceId, trial, onDone }: {
  config: DeviceConfig
  deviceId: string
  trial: string | null
  onDone: () => void
}) {
  const unit = tempUnit(config)
  const toShown = (c: number) => (unit === 'F' ? Math.round(c * 9 / 5 + 32) : Math.round(c * 10) / 10)
  const toC = (v: number) => (unit === 'F' ? Math.round(((v - 32) * 5 / 9) * 10) / 10 : v)
  const initial = {
    rhOn: config.FAN_RH_TRIGGER_PCT != null, rh: config.FAN_RH_TRIGGER_PCT ?? 80,
    tOn: config.FAN_TEMP_TRIGGER_C != null, t: toShown(config.FAN_TEMP_TRIGGER_C ?? 28),
  }
  const [d, setD] = useState(initial)
  const [outcome, setOutcome] = useState<CommandOutcome | null>(null)
  useEffect(() => { setD(initial) }, [config.FAN_RH_TRIGGER_PCT, config.FAN_TEMP_TRIGGER_C, unit])

  const tLo = unit === 'F' ? 59 : 15, tHi = unit === 'F' ? 104 : 40
  const valid = (!d.rhOn || (Number.isInteger(d.rh) && d.rh >= 50 && d.rh <= 95)) && (!d.tOn || (d.t >= tLo && d.t <= tHi))
  const changes: Record<string, number | null> = {}
  const rhNew = d.rhOn ? d.rh : null
  const tNew = d.tOn ? toC(d.t) : null
  if (rhNew !== (config.FAN_RH_TRIGGER_PCT ?? null)) changes.FAN_RH_TRIGGER_PCT = rhNew
  if (d.tOn !== initial.tOn || (d.tOn && d.t !== initial.t)) changes.FAN_TEMP_TRIGGER_C = tNew

  function save() {
    sendSettingsCommand(deviceId, 'update_grow_config', { changes }, trial, o => {
      setOutcome(o)
      if (o.state === 'completed') onDone()
    })
  }

  return (
    <Card title="Also run when it's humid or warm">
      <p className="text-sm text-gray-500 -mt-1">
        Runs the fan continuously — day or night — while either is true. A circulation fan won't lower the humidity reading, but
        moving air dries leaf surfaces (less mold risk on humid nights) and evens out hot spots.
      </p>
      <div className="flex flex-col gap-3">
        <label className="flex items-center gap-3 text-sm text-gray-700">
          <input type="checkbox" checked={d.rhOn} onChange={e => setD({ ...d, rhOn: e.target.checked })} className="w-4 h-4 rounded accent-emerald-500" />
          <span className="flex-1">Humidity above</span>
          <span className="w-24"><NumberInput value={d.rh} step={1} onChange={v => setD({ ...d, rh: v, rhOn: true })} /></span>
          <span className="w-8 text-gray-500">%</span>
        </label>
        <label className="flex items-center gap-3 text-sm text-gray-700">
          <input type="checkbox" checked={d.tOn} onChange={e => setD({ ...d, tOn: e.target.checked })} className="w-4 h-4 rounded accent-emerald-500" />
          <span className="flex-1">Warmer than</span>
          <span className="w-24"><NumberInput value={d.t} step={1} onChange={v => setD({ ...d, t: v, tOn: true })} /></span>
          <span className="w-8 text-gray-500">°{unit}</span>
        </label>
        {!valid && <p className="text-xs text-red-500">Humidity 50–95%, temperature {tLo}–{tHi}°{unit}.</p>}
        <p className="text-xs text-gray-400">
          It switches off again once it's 5 points drier (or about {unit === 'F' ? '2°F' : '1°C'} cooler), runs at least 10 minutes each
          time, and goes back to the normal cycle if the sensor stops reporting. Readings come every 30 minutes.
        </p>
      </div>
      <SaveRow disabled={Object.keys(changes).length === 0 || !valid || outcome?.state === 'waiting'} outcome={outcome} onSave={save} />
    </Card>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="p-4 md:p-8 flex flex-col gap-6 max-w-2xl">
      <h1 className="text-xl font-semibold text-gray-700">Fans</h1>
      {children}
    </div>
  )
}
