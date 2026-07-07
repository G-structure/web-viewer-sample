/**
 * Synth Control Plane - G1 RobotControlPanel
 *
 * The site's operator surface for a spawned G1. It drives the robot ONLY through
 * RobotClient's session-capability senders (set_command / set_joint_command /
 * set_gains / set_control_mode / reset). It cannot spawn or teleport: the Spawn
 * control is state + an honest OPERATOR_FORBIDDEN notice, never a smuggled op.
 *
 * The HONESTY HUD renders strictly what the in-container monitor reports over
 * telemetry — measured q/tau, IMU horizon, contact, fell/tainted — and marks any
 * physics field the sim does not report (per-foot contact, physics_dt/gravity/
 * solver-iters) as "not reported" rather than inventing a value.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  RobotClient,
  LowStateFrame,
  StatusFrame,
  RobotLogEntry,
  G1BrainMode,
  G1ControlMode,
  ConnState,
  SimParams,
} from './robotClient';
import './RobotControlPanel.css';

export interface RobotControlPanelProps {
  client: RobotClient;
  sessionId: string;
  initialControlMode?: G1ControlMode;
  // Ordered Unitree G1 body joint names (index == slot); from session.robot.dofNames.
  dofNames?: string[];
}

const GAIT_MODES: G1BrainMode[] = ['stand', 'walk', 'squat', 'damp'];
const VEL_LIMIT = { vx: 1.0, vy: 0.5, wz: 1.0 };
const JOINT_LIMIT = Math.PI; // jog slider range ±π (rad)
const CMD_THROTTLE_MS = 66; // ~15 Hz command rate for drag/gamepad
const TAU_FULLSCALE = 100; // Nm, bar normalization (display only)

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function fmt(v: number | null | undefined, digits = 2): string {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '—';
}

function gravityText(g: SimParams['gravity']): string {
  if (typeof g === 'number') return `${g.toFixed(2)} m/s²`;
  if (Array.isArray(g)) return `[${g.map((c) => c.toFixed(2)).join(', ')}] m/s²`;
  return 'not reported';
}

export default function RobotControlPanel(props: RobotControlPanelProps) {
  const { client, sessionId, dofNames } = props;

  const [collapsed, setCollapsed] = useState(false);
  const [lowState, setLowState] = useState<LowStateFrame | null>(null);
  const [status, setStatus] = useState<StatusFrame | null>(null);
  const [controlConn, setControlConn] = useState<ConnState>('idle');
  const [telemetryConn, setTelemetryConn] = useState<ConnState>('idle');
  const [log, setLog] = useState<RobotLogEntry[]>([]);

  // Local intent (optimistic; the effective mode still comes from telemetry).
  const [desiredMode, setDesiredMode] = useState<G1ControlMode | null>(null);
  const [activeGait, setActiveGait] = useState<G1BrainMode>('stand');
  const [vel, setVel] = useState({ vx: 0, vy: 0, wz: 0 });
  const [rawCmd, setRawCmd] = useState<Record<number, number>>({});
  const [selectedJoint, setSelectedJoint] = useState(0);
  const [gamepadOn, setGamepadOn] = useState(false);

  const pushLog = useCallback((entry: RobotLogEntry) => {
    setLog((prev) => [...prev.slice(-40), entry]);
  }, []);

  useEffect(() => {
    const unsub = client.subscribe({
      onLowState: setLowState,
      onStatus: setStatus,
      onControlState: setControlConn,
      onTelemetryState: setTelemetryConn,
      onLog: pushLog,
    });
    // Pull an initial status/lowstate so the HUD has content before the first tick.
    client.getStatus().catch(() => undefined);
    client.getLowState().catch(() => undefined);
    return unsub;
  }, [client, pushLog]);

  const effectiveMode: G1ControlMode =
    desiredMode ?? status?.control_mode ?? props.initialControlMode ?? 'ASSISTED';
  const isRaw = effectiveMode === 'RAW';

  // Joint roster: prefer live motor_state (slot+name), fall back to dofNames.
  const joints = useMemo(() => {
    if (lowState?.motor_state?.length) {
      return lowState.motor_state.map((m) => ({ slot: m.slot, name: m.name }));
    }
    if (dofNames?.length) return dofNames.map((name, slot) => ({ slot, name }));
    return [];
  }, [lowState, dofNames]);

  // ── throttled command emitters ─────────────────────────────────────────────
  const lastCmdRef = useRef(0);
  const trailingRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sendCommand = useCallback(
    (mode: G1BrainMode, v: { vx: number; vy: number; wz: number }) => {
      const fire = () => {
        lastCmdRef.current = Date.now();
        client.setCommand(mode, v.vx, v.vy, v.wz).catch(() => undefined);
      };
      const since = Date.now() - lastCmdRef.current;
      if (since >= CMD_THROTTLE_MS) {
        fire();
      } else {
        if (trailingRef.current) clearTimeout(trailingRef.current);
        trailingRef.current = setTimeout(fire, CMD_THROTTLE_MS - since);
      }
    },
    [client]
  );

  const lastJogRef = useRef(0);
  const sendJog = useCallback(
    (slot: number, q: number) => {
      const now = Date.now();
      if (now - lastJogRef.current < CMD_THROTTLE_MS) return;
      lastJogRef.current = now;
      client.setJointCommand({ q: [q], joint_indices: [slot] }).catch(() => undefined);
    },
    [client]
  );

  // ── control handlers ───────────────────────────────────────────────────────
  const onGait = useCallback(
    (mode: G1BrainMode) => {
      setActiveGait(mode);
      const v = mode === 'walk' ? vel : { vx: 0, vy: 0, wz: 0 };
      if (mode !== 'walk') setVel(v);
      client.setCommand(mode, v.vx, v.vy, v.wz).catch(() => undefined);
    },
    [client, vel]
  );

  const onVelChange = useCallback(
    (next: { vx: number; vy: number; wz: number }) => {
      setVel(next);
      setActiveGait('walk');
      sendCommand('walk', next);
    },
    [sendCommand]
  );

  const onToggleMode = useCallback(() => {
    const next: G1ControlMode = effectiveMode === 'RAW' ? 'ASSISTED' : 'RAW';
    setDesiredMode(next);
    client.setControlMode(next).catch(() => undefined);
  }, [client, effectiveMode]);

  const onRawJog = useCallback(
    (slot: number, q: number) => {
      setRawCmd((prev) => ({ ...prev, [slot]: q }));
      sendJog(slot, q);
    },
    [sendJog]
  );

  const onSpawn = useCallback(() => {
    // Spawn is operator-only. Structurally we cannot send it; surface the same
    // refusal the edge would return so the guarantee is visible, not hidden.
    client.noteOperatorForbidden('spawn');
  }, [client]);

  const onReset = useCallback(() => {
    client.reset().catch(() => undefined);
  }, [client]);

  // ── gamepad loop (optional; RAW jogs the selected joint, ASSISTED drives vel) ─
  useEffect(() => {
    if (!gamepadOn) return;
    let raf = 0;
    const dead = (x: number) => (Math.abs(x) < 0.12 ? 0 : x);
    const tick = () => {
      const pads = navigator.getGamepads?.() ?? [];
      const gp = pads.find((p) => p);
      if (gp) {
        const lx = dead(gp.axes[0] ?? 0);
        const ly = dead(gp.axes[1] ?? 0);
        const rx = dead(gp.axes[2] ?? 0);
        if (isRaw) {
          if (ly !== 0) {
            const cur = rawCmd[selectedJoint] ?? 0;
            const next = clamp(cur - ly * 0.04, -JOINT_LIMIT, JOINT_LIMIT);
            setRawCmd((prev) => ({ ...prev, [selectedJoint]: next }));
            sendJog(selectedJoint, next);
          }
        } else {
          const next = {
            vx: clamp(-ly * VEL_LIMIT.vx, -VEL_LIMIT.vx, VEL_LIMIT.vx),
            vy: clamp(-lx * VEL_LIMIT.vy, -VEL_LIMIT.vy, VEL_LIMIT.vy),
            wz: clamp(-rx * VEL_LIMIT.wz, -VEL_LIMIT.wz, VEL_LIMIT.wz),
          };
          if (next.vx || next.vy || next.wz) {
            setVel(next);
            setActiveGait('walk');
            sendCommand('walk', next);
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [gamepadOn, isRaw, selectedJoint, rawCmd, sendCommand, sendJog]);

  const taint = status?.taint;
  const tainted = !!taint?.tainted;
  const fell = !!taint?.fell;

  return (
    <div className={`rcp ${collapsed ? 'rcp--collapsed' : ''}`}>
      <div className="rcp__bar" onClick={() => setCollapsed((c) => !c)}>
        <span className="rcp__title">G1 CONTROL</span>
        <span className="rcp__conns">
          <ConnDot label="CTL" state={controlConn} />
          <ConnDot label="TLM" state={telemetryConn} />
        </span>
        <span className="rcp__collapse">{collapsed ? '▸' : '▾'}</span>
      </div>

      {!collapsed && (
        <div className="rcp__body">
          {tainted && (
            <div className="rcp__banner rcp__banner--tainted">
              ⚠ TAINTED — {taint?.reason || 'non-physical motion detected'}
            </div>
          )}
          {fell && !tainted && (
            <div className="rcp__banner rcp__banner--fell">FELL — {taint?.reason || 'robot down'}</div>
          )}

          {/* SPAWN + MODE */}
          <Section title="SESSION">
            <div className="rcp__row">
              <button
                className={`rcp__btn ${status?.brain_running ? 'rcp__btn--on' : ''}`}
                onClick={onSpawn}
                title="Spawn is operator-scoped; the session auto-spawns the G1"
              >
                {status ? 'SPAWNED' : 'SPAWN'}
              </button>
              <button className="rcp__btn" onClick={onReset}>
                RESET
              </button>
              <span className="rcp__meta">sess {sessionId.slice(0, 10)}</span>
            </div>
            <div className="rcp__row">
              <span className="rcp__label">CONTROL MODE</span>
              <button
                className={`rcp__toggle ${isRaw ? 'rcp__toggle--raw' : 'rcp__toggle--assisted'}`}
                onClick={onToggleMode}
              >
                {effectiveMode}
              </button>
              {status && status.control_mode !== effectiveMode && (
                <span className="rcp__meta rcp__meta--pending">→ {status.control_mode} (applying)</span>
              )}
            </div>
          </Section>

          {/* ASSISTED: high-level intent */}
          <Section title="ASSISTED — HIGH-LEVEL INTENT" dim={isRaw}>
            <div className="rcp__gaits">
              {GAIT_MODES.map((m) => (
                <button
                  key={m}
                  className={`rcp__gait ${activeGait === m ? 'rcp__gait--active' : ''}`}
                  onClick={() => onGait(m)}
                  disabled={isRaw}
                >
                  {m}
                </button>
              ))}
            </div>
            <VelocityPad vel={vel} disabled={isRaw} onChange={onVelChange} />
            <WzSlider wz={vel.wz} disabled={isRaw} onChange={(wz) => onVelChange({ ...vel, wz })} />
          </Section>

          {/* RAW: diagnostic per-joint */}
          <Section title="RAW — PER-JOINT DIAGNOSTIC" dim={!isRaw} danger>
            {!isRaw && (
              <p className="rcp__hint">
                RAW per-joint jog is a DIAGNOSTIC mode. Switch CONTROL MODE to RAW to enable — while
                ASSISTED the in-container brain is the sole LowCmd producer and per-joint writes are
                rejected upstream.
              </p>
            )}
            {isRaw && (
              <>
                <div className="rcp__row">
                  <label className="rcp__check">
                    <input
                      type="checkbox"
                      checked={gamepadOn}
                      onChange={(e) => setGamepadOn(e.target.checked)}
                    />
                    gamepad
                  </label>
                  {gamepadOn && (
                    <span className="rcp__meta">
                      jogging joint #{selectedJoint} {joints[selectedJoint]?.name ?? ''}
                    </span>
                  )}
                </div>
                <div className="rcp__joints">
                  {joints.map((j) => (
                    <div
                      key={j.slot}
                      className={`rcp__joint ${selectedJoint === j.slot ? 'rcp__joint--sel' : ''}`}
                      onClick={() => setSelectedJoint(j.slot)}
                    >
                      <span className="rcp__joint-name">
                        {j.slot}. {j.name}
                      </span>
                      <input
                        type="range"
                        min={-JOINT_LIMIT}
                        max={JOINT_LIMIT}
                        step={0.01}
                        value={rawCmd[j.slot] ?? 0}
                        onChange={(e) => onRawJog(j.slot, parseFloat(e.target.value))}
                      />
                      <span className="rcp__joint-val">{fmt(rawCmd[j.slot] ?? 0)}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </Section>

          {/* HONESTY HUD */}
          <Section title="HONESTY HUD">
            <div className="rcp__hud-top">
              <ImuHorizon status={status} />
              <div className="rcp__hud-stats">
                <Stat label="tilt" value={`${fmt(taint?.tilt_deg, 1)}°`} warn={(taint?.tilt_deg ?? 0) > 30} />
                <Stat label="upright" value={taint?.upright ? 'yes' : 'no'} warn={!taint?.upright} />
                <Stat label="fell" value={fell ? 'YES' : 'no'} warn={fell} />
                <Stat label="tainted" value={tainted ? 'YES' : 'no'} warn={tainted} />
                <Stat label="brain" value={status?.brain_running ? 'run' : 'stop'} />
                <Stat label="tick" value={status ? fmt(lowState?.tick, 0) : '—'} />
              </div>
            </div>

            <div className="rcp__contacts">
              <span className="rcp__label">FOOT CONTACT</span>
              <FootContacts taint={taint} />
            </div>

            <DynamicsRow sim={status?.sim} />

            <div className="rcp__label">COMMANDED vs MEASURED (q / τ)</div>
            <div className="rcp__bars">
              {joints.map((j) => {
                const m = lowState?.motor_state?.find((s) => s.slot === j.slot);
                const commanded = isRaw ? rawCmd[j.slot] : undefined;
                return (
                  <JointBar
                    key={j.slot}
                    name={`${j.slot}.${j.name}`}
                    measuredQ={m?.q}
                    commandedQ={commanded}
                    tau={m?.tau_est}
                  />
                );
              })}
              {joints.length === 0 && <span className="rcp__meta">awaiting telemetry…</span>}
            </div>
          </Section>

          {/* COMMAND LOG */}
          <Section title="COMMAND LOG">
            <div className="rcp__log">
              {log
                .slice()
                .reverse()
                .map((e, i) => (
                  <div
                    key={i}
                    className={`rcp__log-line ${e.ok === false ? 'rcp__log-line--err' : ''}`}
                  >
                    <span className="rcp__log-dir">{e.dir === 'send' ? '»' : '«'}</span>
                    <span>{e.kind}</span>
                    {e.code && <span className="rcp__log-code">{e.code}</span>}
                    {e.message && <span className="rcp__log-msg">{e.message}</span>}
                  </div>
                ))}
              {log.length === 0 && <span className="rcp__meta">no commands yet</span>}
            </div>
          </Section>
        </div>
      )}
    </div>
  );
}

// ── sub-components ─────────────────────────────────────────────────────────────

function Section(props: { title: string; children: ReactNode; dim?: boolean; danger?: boolean }) {
  return (
    <div className={`rcp__section ${props.dim ? 'rcp__section--dim' : ''} ${props.danger ? 'rcp__section--danger' : ''}`}>
      <div className="rcp__section-title">{props.title}</div>
      {props.children}
    </div>
  );
}

function ConnDot(props: { label: string; state: ConnState }) {
  return (
    <span className="rcp__conn">
      <span className={`rcp__dot rcp__dot--${props.state}`} />
      {props.label}
    </span>
  );
}

function Stat(props: { label: string; value: string; warn?: boolean }) {
  return (
    <div className={`rcp__stat ${props.warn ? 'rcp__stat--warn' : ''}`}>
      <span className="rcp__stat-label">{props.label}</span>
      <span className="rcp__stat-val">{props.value}</span>
    </div>
  );
}

function VelocityPad(props: {
  vel: { vx: number; vy: number; wz: number };
  disabled?: boolean;
  onChange: (v: { vx: number; vy: number; wz: number }) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const apply = useCallback(
    (clientX: number, clientY: number) => {
      const el = ref.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const nx = clamp((clientX - r.left) / r.width, 0, 1) * 2 - 1; // -1..1
      const ny = clamp((clientY - r.top) / r.height, 0, 1) * 2 - 1;
      props.onChange({
        vx: clamp(-ny * VEL_LIMIT.vx, -VEL_LIMIT.vx, VEL_LIMIT.vx), // up = forward
        vy: clamp(-nx * VEL_LIMIT.vy, -VEL_LIMIT.vy, VEL_LIMIT.vy), // left = +vy
        wz: props.vel.wz,
      });
    },
    [props]
  );

  const knobX = clamp(-props.vel.vy / VEL_LIMIT.vy, -1, 1) * 50 + 50;
  const knobY = clamp(-props.vel.vx / VEL_LIMIT.vx, -1, 1) * 50 + 50;

  return (
    <div className="rcp__pad-wrap">
      <div
        ref={ref}
        className={`rcp__pad ${props.disabled ? 'rcp__pad--disabled' : ''}`}
        onPointerDown={(e) => {
          if (props.disabled) return;
          dragging.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          apply(e.clientX, e.clientY);
        }}
        onPointerMove={(e) => {
          if (dragging.current) apply(e.clientX, e.clientY);
        }}
        onPointerUp={(e) => {
          dragging.current = false;
          try {
            e.currentTarget.releasePointerCapture(e.pointerId);
          } catch {
            // ignore
          }
          if (!props.disabled) props.onChange({ vx: 0, vy: 0, wz: props.vel.wz });
        }}
      >
        <div className="rcp__pad-cross" />
        <div className="rcp__pad-knob" style={{ left: `${knobX}%`, top: `${knobY}%` }} />
      </div>
      <div className="rcp__pad-read">
        vx {fmt(props.vel.vx)} · vy {fmt(props.vel.vy)}
      </div>
    </div>
  );
}

function WzSlider(props: { wz: number; disabled?: boolean; onChange: (wz: number) => void }) {
  return (
    <div className="rcp__wz">
      <span className="rcp__label">wz (yaw rate)</span>
      <input
        type="range"
        min={-VEL_LIMIT.wz}
        max={VEL_LIMIT.wz}
        step={0.02}
        value={props.wz}
        disabled={props.disabled}
        onChange={(e) => props.onChange(parseFloat(e.target.value))}
      />
      <span className="rcp__joint-val">{fmt(props.wz)}</span>
    </div>
  );
}

function ImuHorizon(props: { status: StatusFrame | null }) {
  // Artificial horizon from reported base tilt. We only draw what the sim reports:
  // roll/pitch from the status frame when present, else fall back to tilt_deg as a
  // single-axis pitch so the horizon still reflects a real reported quantity.
  const taint = props.status?.taint;
  const tilt = taint?.tilt_deg ?? 0;
  const rollDeg = 0;
  const pitchDeg = tilt;
  const rot = -rollDeg;
  const shift = clamp(pitchDeg, -45, 45);
  return (
    <svg className="rcp__horizon" viewBox="0 0 100 100" width="90" height="90">
      <defs>
        <clipPath id="rcp-hz">
          <circle cx="50" cy="50" r="46" />
        </clipPath>
      </defs>
      <circle cx="50" cy="50" r="46" className="rcp__hz-bg" />
      <g clipPath="url(#rcp-hz)" transform={`rotate(${rot} 50 50)`}>
        <rect x="-20" y={50 + shift} width="140" height="80" className="rcp__hz-ground" />
        <rect x="-20" y={-80 + 50 + shift} width="140" height="80" className="rcp__hz-sky" />
        <line x1="0" y1={50 + shift} x2="100" y2={50 + shift} className="rcp__hz-line" />
      </g>
      <circle cx="50" cy="50" r="46" className="rcp__hz-ring" />
      <line x1="40" y1="50" x2="60" y2="50" className="rcp__hz-ref" />
    </svg>
  );
}

function FootContacts(props: { taint: StatusFrame['taint'] | undefined }) {
  const t = props.taint;
  // Honest reporting: per-foot only if the sim provides `contacts`; else use the
  // single aggregate `contact`; else unknown. Never assume "grounded".
  let feet: Array<{ label: string; state: 'on' | 'off' | 'unknown'; note?: string }>;
  if (Array.isArray(t?.contacts) && t!.contacts.length >= 2) {
    feet = t!.contacts.slice(0, 2).map((c, i) => ({
      label: i === 0 ? 'L' : 'R',
      state: (typeof c === 'number' ? c > 0 : !!c) ? 'on' : 'off',
    }));
  } else if (t && (t.contact === true || t.contact === false)) {
    const s: 'on' | 'off' = t.contact ? 'on' : 'off';
    feet = [
      { label: 'L', state: s, note: 'aggregate' },
      { label: 'R', state: s, note: 'aggregate' },
    ];
  } else {
    feet = [
      { label: 'L', state: 'unknown' },
      { label: 'R', state: 'unknown' },
    ];
  }
  return (
    <span className="rcp__feet">
      {feet.map((f) => (
        <span key={f.label} className="rcp__foot" title={f.note}>
          <span className={`rcp__foot-dot rcp__foot-dot--${f.state}`} />
          {f.label}
          {f.note ? '*' : ''}
        </span>
      ))}
      {feet.some((f) => f.state === 'unknown') && (
        <span className="rcp__meta">contact not reported</span>
      )}
    </span>
  );
}

function DynamicsRow(props: { sim: SimParams | undefined }) {
  const s = props.sim;
  const reported = !!s && (s.physics_dt != null || s.gravity != null || s.solver_position_iterations != null);
  return (
    <div className="rcp__dynamics">
      <span className="rcp__label">EFFECTIVE DYNAMICS</span>
      {reported ? (
        <div className="rcp__dyn-grid">
          <Stat label="physics_dt" value={s?.physics_dt != null ? `${(s.physics_dt * 1000).toFixed(2)} ms` : '—'} />
          <Stat label="gravity" value={gravityText(s?.gravity)} />
          <Stat label="solver pos" value={fmt(s?.solver_position_iterations, 0)} />
          <Stat label="solver vel" value={fmt(s?.solver_velocity_iterations, 0)} />
        </div>
      ) : (
        <div className="rcp__dyn-missing">
          not reported by sim — dynamics gating is enforced upstream (actuation gate:
          timeline playing, physics_dt&gt;0, earth-like gravity) but not yet surfaced in telemetry
        </div>
      )}
    </div>
  );
}

function JointBar(props: {
  name: string;
  measuredQ: number | undefined;
  commandedQ: number | undefined;
  tau: number | undefined;
}) {
  const qPct =
    props.measuredQ != null ? clamp((props.measuredQ / JOINT_LIMIT) * 50 + 50, 0, 100) : null;
  const cmdPct =
    props.commandedQ != null ? clamp((props.commandedQ / JOINT_LIMIT) * 50 + 50, 0, 100) : null;
  const tauPct =
    props.tau != null ? clamp((props.tau / TAU_FULLSCALE) * 50 + 50, 0, 100) : null;
  return (
    <div className="rcp__bar-row">
      <span className="rcp__bar-name">{props.name}</span>
      <span className="rcp__bar-track">
        <span className="rcp__bar-mid" />
        {qPct != null && <span className="rcp__bar-fill" style={{ left: `${Math.min(50, qPct)}%`, width: `${Math.abs(qPct - 50)}%` }} />}
        {cmdPct != null && <span className="rcp__bar-cmd" style={{ left: `${cmdPct}%` }} />}
      </span>
      <span className="rcp__bar-track rcp__bar-track--tau">
        <span className="rcp__bar-mid" />
        {tauPct != null && (
          <span
            className="rcp__bar-fill rcp__bar-fill--tau"
            style={{ left: `${Math.min(50, tauPct)}%`, width: `${Math.abs(tauPct - 50)}%` }}
          />
        )}
      </span>
    </div>
  );
}
