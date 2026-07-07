/**
 * Synth Control Plane - G1 robot WS client
 *
 * Talks to the control-plane-api robot surface:
 *   CONTROL   : wss://<api>/v1/robot/{session}/control    (commands -> acks)
 *   TELEMETRY : wss://<api>/v1/robot/{session}/telemetry   (>=30Hz lowstate/status)
 *
 * NON-CHEATING / SECURITY INVARIANT (structural, not cosmetic):
 * This client exposes ONLY the session-capability senders (set_command,
 * set_joint_command, set_gains, set_control_mode, reset, get_lowstate,
 * get_status). There is no generic `send(type)` and no `spawn()`. The browser
 * therefore physically cannot emit an operator/exec op from this module — and
 * even if it could, the control-plane edge whitelists command types and the
 * in-container extension enforces capability. Spawn/teleport are unreachable by
 * construction here (belt, braces, and a padlock).
 *
 * The auth token is the raw URL-path viewer token (the v2 signed neko viewer
 * token the session page hands out), passed verbatim as ?token=. It never grants
 * operator scope.
 */

export type G1BrainMode = "stand" | "walk" | "damp" | "squat";
export type G1ControlMode = "RAW" | "ASSISTED";
export type ConnState = "idle" | "connecting" | "open" | "closed" | "error";

// ── Telemetry shapes (mirror robots.g1.get_lowstate / get_status) ────────────
export interface LowStateImu {
  quaternion: [number, number, number, number]; // w, x, y, z
  gyroscope: [number, number, number];
  accelerometer: [number, number, number];
  rpy: [number, number, number]; // roll, pitch, yaw (rad)
}

export interface MotorState {
  slot: number; // Unitree G1JointIndex order, 0..28
  name: string;
  q: number; // measured position (rad)
  dq: number; // measured velocity (rad/s)
  tau_est: number; // estimated joint torque (Nm)
  mode: number;
}

export interface LowStateFrame {
  type: "lowstate";
  ts: number;
  tick: number;
  mode_pr: number;
  mode_machine: number;
  imu: LowStateImu;
  motor_state: MotorState[];
}

export interface StatusSetpoint {
  mode: string;
  vx: number;
  vy: number;
  wz: number;
}

/**
 * The honest fall/teleport status the in-container monitor derives. Beyond the
 * documented {upright,fell,tainted,tilt_deg,reason}, the extension's status_detail
 * also carries proj_gravity_z / base_height / root_speed / max_effort / contact.
 * They are OPTIONAL here: the HUD renders them only when the sim actually reports
 * them, and shows "not reported" otherwise — it never fabricates physics.
 */
export interface StatusTaint {
  upright: boolean;
  fell: boolean;
  tainted: boolean;
  tilt_deg: number;
  reason: string;
  proj_gravity_z?: number;
  base_height?: number | null;
  root_speed?: number | null;
  max_effort?: number | null;
  contact?: boolean | null; // aggregate ground contact (single bool)
  contacts?: Array<boolean | number>; // per-foot, if the sim ever reports it
}

/**
 * Effective dynamics parameters, if the sim reports them. Same honesty rule: the
 * HUD confirms "dynamics really on" ONLY from real reported values, never a
 * plausible-looking default. Absent today in the documented stream (backend TODO).
 */
export interface SimParams {
  physics_dt?: number;
  gravity?: number | [number, number, number];
  solver_position_iterations?: number;
  solver_velocity_iterations?: number;
}

export interface StatusFrame {
  type: "status";
  ts: number;
  control_mode: G1ControlMode;
  brain_running: boolean;
  setpoint: StatusSetpoint;
  taint: StatusTaint;
  sim?: SimParams;
}

export interface AckFrame {
  type: "ack";
  id?: string;
  ok: true;
  result: unknown;
}

export interface ErrorFrame {
  type: "error";
  id?: string;
  ok: false;
  error: { code: string; message: string };
}

export type TelemetryFrame = LowStateFrame | StatusFrame | AckFrame | ErrorFrame;

export interface RobotLogEntry {
  ts: number;
  dir: "send" | "recv";
  kind: string; // command type, "ack", "error", "notice"
  id?: string;
  ok?: boolean;
  code?: string;
  message?: string;
}

export interface RobotClientHandlers {
  onLowState?: (frame: LowStateFrame) => void;
  onStatus?: (frame: StatusFrame) => void;
  onAck?: (frame: AckFrame) => void;
  onError?: (frame: ErrorFrame) => void;
  onControlState?: (state: ConnState) => void;
  onTelemetryState?: (state: ConnState) => void;
  onLog?: (entry: RobotLogEntry) => void;
}

// ── Raw viewer token + URL helpers ───────────────────────────────────────────

/** The raw signed viewer token from the URL path (payload.signature). */
export function getRawViewerToken(): string {
  return decodeURIComponent(window.location.pathname)
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\s/g, "");
}

function robotWsUrl(
  apiBaseUrl: string,
  sessionId: string,
  kind: "control" | "telemetry",
  token: string
): string {
  const url = new URL(apiBaseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `/v1/robot/${encodeURIComponent(sessionId)}/${kind}`;
  url.searchParams.set("token", token);
  return url.toString();
}

/**
 * Tolerant decode of an inbound frame. Accepts the WS text payload OR a stream
 * custom-event wrapper (onCustomEvent may hand us {data}/{message}/{payload} or a
 * raw string). Returns a typed frame or null if it is not robot telemetry.
 */
export function decodeTelemetryFrame(raw: unknown): TelemetryFrame | null {
  let obj: unknown = raw;

  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return null;
    }
  }

  if (obj && typeof obj === "object") {
    const rec = obj as Record<string, unknown>;
    // Unwrap common custom-event envelopes that carry the JSON body in a field.
    if (typeof rec.type !== "string") {
      for (const key of ["data", "message", "payload", "detail"]) {
        const inner = rec[key];
        if (typeof inner === "string") {
          try {
            obj = JSON.parse(inner);
          } catch {
            continue;
          }
          break;
        }
        if (inner && typeof inner === "object" && typeof (inner as Record<string, unknown>).type === "string") {
          obj = inner;
          break;
        }
      }
    }
  }

  if (!obj || typeof obj !== "object") return null;
  const t = (obj as Record<string, unknown>).type;
  if (t === "lowstate" || t === "status" || t === "ack" || t === "error") {
    return obj as TelemetryFrame;
  }
  return null;
}

interface Pending {
  resolve: (frame: AckFrame) => void;
  reject: (frame: ErrorFrame) => void;
  timer: ReturnType<typeof setTimeout>;
}

const ACK_TIMEOUT_MS = 10000;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 5000;
const TELEMETRY_PING_MS = 15000;

export interface RobotClientOptions {
  apiBaseUrl: string;
  sessionId: string;
  token: string;
  telemetryRateHz?: number;
}

export class RobotClient {
  private readonly apiBaseUrl: string;
  private readonly sessionId: string;
  private readonly token: string;
  private readonly telemetryRateHz: number;

  private control: WebSocket | null = null;
  private telemetry: WebSocket | null = null;
  private controlState: ConnState = "idle";
  private telemetryState: ConnState = "idle";

  private closed = false;
  private controlRetries = 0;
  private telemetryRetries = 0;
  private controlReconnect: ReturnType<typeof setTimeout> | null = null;
  private telemetryReconnect: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  private seq = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly handlers = new Set<RobotClientHandlers>();

  constructor(opts: RobotClientOptions) {
    this.apiBaseUrl = opts.apiBaseUrl;
    this.sessionId = opts.sessionId;
    this.token = opts.token;
    this.telemetryRateHz = opts.telemetryRateHz ?? 30;
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────
  connect(): void {
    this.closed = false;
    this.openControl();
    this.openTelemetry();
    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => this.pingTelemetry(), TELEMETRY_PING_MS);
    }
  }

  close(): void {
    this.closed = true;
    if (this.controlReconnect) clearTimeout(this.controlReconnect);
    if (this.telemetryReconnect) clearTimeout(this.telemetryReconnect);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject({ type: "error", ok: false, error: { code: "CLOSED", message: "client closed" } });
    }
    this.pending.clear();
    try {
      this.control?.close();
    } catch {
      // ignore
    }
    try {
      this.telemetry?.close();
    } catch {
      // ignore
    }
    this.control = null;
    this.telemetry = null;
  }

  subscribe(handlers: RobotClientHandlers): () => void {
    this.handlers.add(handlers);
    handlers.onControlState?.(this.controlState);
    handlers.onTelemetryState?.(this.telemetryState);
    return () => {
      this.handlers.delete(handlers);
    };
  }

  getControlState(): ConnState {
    return this.controlState;
  }

  getTelemetryState(): ConnState {
    return this.telemetryState;
  }

  // ── SESSION-CAPABILITY SENDERS (the entire public write surface) ─────────────
  setCommand(mode: G1BrainMode, vx = 0, vy = 0, wz = 0): Promise<AckFrame> {
    return this.send({ type: "set_command", mode, vx, vy, wz });
  }

  setJointCommand(cmd: {
    q?: number[];
    dq?: number[];
    tau?: number[];
    kp?: number[];
    kd?: number[];
    joint_indices?: number[];
  }): Promise<AckFrame> {
    return this.send({ type: "set_joint_command", ...cmd });
  }

  setGains(kp: number[], kd: number[], joint_indices?: number[]): Promise<AckFrame> {
    return this.send({ type: "set_gains", kp, kd, ...(joint_indices ? { joint_indices } : {}) });
  }

  setControlMode(mode: G1ControlMode): Promise<AckFrame> {
    return this.send({ type: "set_control_mode", mode });
  }

  reset(): Promise<AckFrame> {
    return this.send({ type: "reset" });
  }

  getLowState(): Promise<AckFrame> {
    return this.send({ type: "get_lowstate" });
  }

  getStatus(): Promise<AckFrame> {
    return this.send({ type: "get_status" });
  }

  /**
   * Feed a stream custom-event (SynthViewer.onCustomEvent) into the same decoder
   * as the telemetry socket. Lets LowState/status arrive over the Omniverse
   * data-channel too, without ever becoming a second command path.
   */
  ingestCustomEvent(raw: unknown): void {
    const frame = decodeTelemetryFrame(raw);
    if (frame) this.dispatchFrame(frame);
  }

  /**
   * Record — WITHOUT sending anything — that an operator-only op was requested.
   * Used by the Spawn control so the UI shows the guard is real (mirrors the edge
   * OPERATOR_FORBIDDEN refusal) instead of emitting a frame that would be rejected.
   */
  noteOperatorForbidden(op: string): void {
    this.emitLog({
      ts: Date.now(),
      dir: "recv",
      kind: "notice",
      ok: false,
      code: "OPERATOR_FORBIDDEN",
      message: `${op} is operator-scoped; the session surface cannot issue it`,
    });
  }

  // ── internals ────────────────────────────────────────────────────────────────
  private send(body: Record<string, unknown> & { type: string }): Promise<AckFrame> {
    const id = `c${++this.seq}`;
    const msg = { ...body, id };
    this.emitLog({ ts: Date.now(), dir: "send", kind: body.type, id });
    return new Promise<AckFrame>((resolve, reject) => {
      if (!this.control || this.control.readyState !== WebSocket.OPEN) {
        reject({
          type: "error",
          id,
          ok: false,
          error: { code: "NOT_CONNECTED", message: "control socket not open" },
        });
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject({
          type: "error",
          id,
          ok: false,
          error: { code: "TIMEOUT", message: `no ack for ${body.type} within ${ACK_TIMEOUT_MS}ms` },
        });
      }, ACK_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.control.send(JSON.stringify(msg));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject({
          type: "error",
          id,
          ok: false,
          error: { code: "SEND_FAILED", message: String(err) },
        });
      }
    });
  }

  private openControl(): void {
    if (this.closed) return;
    this.setControlState("connecting");
    const ws = new WebSocket(robotWsUrl(this.apiBaseUrl, this.sessionId, "control", this.token));
    this.control = ws;
    ws.onopen = () => {
      this.controlRetries = 0;
      this.setControlState("open");
    };
    ws.onmessage = (ev) => this.onControlMessage(ev.data);
    ws.onerror = () => this.setControlState("error");
    ws.onclose = () => {
      this.setControlState("closed");
      this.scheduleControlReconnect();
    };
  }

  private openTelemetry(): void {
    if (this.closed) return;
    this.setTelemetryState("connecting");
    const ws = new WebSocket(robotWsUrl(this.apiBaseUrl, this.sessionId, "telemetry", this.token));
    this.telemetry = ws;
    ws.onopen = () => {
      this.telemetryRetries = 0;
      this.setTelemetryState("open");
      try {
        ws.send(JSON.stringify({ type: "subscribe", rate_hz: this.telemetryRateHz }));
      } catch {
        // ignore
      }
    };
    ws.onmessage = (ev) => {
      const frame = decodeTelemetryFrame(ev.data);
      if (frame) this.dispatchFrame(frame);
    };
    ws.onerror = () => this.setTelemetryState("error");
    ws.onclose = () => {
      this.setTelemetryState("closed");
      this.scheduleTelemetryReconnect();
    };
  }

  private onControlMessage(data: unknown): void {
    const frame = decodeTelemetryFrame(data);
    if (!frame) return;
    if (frame.type === "ack" || frame.type === "error") {
      const id = frame.id;
      if (id && this.pending.has(id)) {
        const p = this.pending.get(id)!;
        clearTimeout(p.timer);
        this.pending.delete(id);
        if (frame.type === "ack") p.resolve(frame);
        else p.reject(frame);
      }
    }
    this.dispatchFrame(frame);
  }

  private dispatchFrame(frame: TelemetryFrame): void {
    switch (frame.type) {
      case "lowstate":
        for (const h of this.handlers) h.onLowState?.(frame);
        break;
      case "status":
        for (const h of this.handlers) h.onStatus?.(frame);
        break;
      case "ack":
        this.emitLog({ ts: Date.now(), dir: "recv", kind: "ack", id: frame.id, ok: true });
        for (const h of this.handlers) h.onAck?.(frame);
        break;
      case "error":
        this.emitLog({
          ts: Date.now(),
          dir: "recv",
          kind: "error",
          id: frame.id,
          ok: false,
          code: frame.error?.code,
          message: frame.error?.message,
        });
        for (const h of this.handlers) h.onError?.(frame);
        break;
    }
  }

  private pingTelemetry(): void {
    if (this.telemetry && this.telemetry.readyState === WebSocket.OPEN) {
      try {
        this.telemetry.send(JSON.stringify({ type: "ping" }));
      } catch {
        // ignore
      }
    }
  }

  private scheduleControlReconnect(): void {
    if (this.closed) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.controlRetries++);
    this.controlReconnect = setTimeout(() => this.openControl(), delay);
  }

  private scheduleTelemetryReconnect(): void {
    if (this.closed) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.telemetryRetries++);
    this.telemetryReconnect = setTimeout(() => this.openTelemetry(), delay);
  }

  private setControlState(state: ConnState): void {
    this.controlState = state;
    for (const h of this.handlers) h.onControlState?.(state);
  }

  private setTelemetryState(state: ConnState): void {
    this.telemetryState = state;
    for (const h of this.handlers) h.onTelemetryState?.(state);
  }

  private emitLog(entry: RobotLogEntry): void {
    for (const h of this.handlers) h.onLog?.(entry);
  }
}
