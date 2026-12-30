/**
 * Direct Web Bluetooth driver for the HPRT MT53 2×3" ZINK photo printer.
 *
 * Wire protocol derived from HeyPhoto's `com.hprt.mt53lib` (`t6.b` / `v6.c`) and BLE transport
 * from `com.hprt.cp4100ssdk.zx.operator.bluetooth.BluetoothOperator`:
 * - BLE Service `0000ff00`:
 *     - `0000ff02`: write characteristic
 *     - `0000ff01`: protocol response notify
 *     - `0000ff03`: hardware flow-control notify:
 *         - [0x02, mtuLo, mtuHi] -> printer's BLE write MTU
 *         - [0x01, credits]      -> credit grant (capped at 40; each write consumes 1 credit)
 * - Control frames:
 *     [0x02, cmd, 'H','P','R','T','T','R','P','H', seq, lenLo, lenHi, ...payload, crc32LE(4), 0x45]
 * - JPEG print frame:
 *     [0x02, 0x00, 'J','P','G', lenLE(4), ...jpegBytes, crc32LE(4), 0x45]
 * - Responses on `0000ff01`:
 *     [0x02, respCmd, seq, lenLo, lenHi, ...payload, crc32LE(4), 0x45]
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Standard IEEE 802.3 CRC-32 matching `v6.c.h()` bit-for-bit. */
export function mt53Crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function uint16LE(value: number): [number, number] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function uint32LE(value: number): [number, number, number, number] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function toHex(bytes: Uint8Array, maxLen = 24): string {
  const slice = bytes.length > maxLen ? bytes.slice(0, maxLen) : bytes;
  const hex = Array.from(slice, (b) => b.toString(16).padStart(2, '0')).join(' ');
  return bytes.length > maxLen ? `${hex}… (${bytes.length}B)` : hex;
}

export const MT53_CMD = {
  PRINT_IMAGE: 0x00,
  FIRMWARE_VERSION: 0x03,
  SERIAL_NUMBER: 0x09,
  PRINTER_STATUS: 0x0b,
  BATTERY: 0x0f,
} as const;

export const MT53_RESP = {
  FIRMWARE_VERSION: 0x04,
  SERIAL_NUMBER: 0x0a,
  PRINTER_STATUS: 0x0c,
  BATTERY: 0x10,
  AUTO_STATUS: 0x17,
  PRINTER_STATUS_ALT: 0x30,
} as const;

export const MT53_AUTO_PRINT_STATE = {
  IDLE: 0,
  PREPARING: 1,
  PRINT_START: 2,
  PRINTING_3: 3,
  PRINTING_4: 4,
  PRINTING_5: 5,
  PRINTING_6: 6,
  PRINT_COMPLETE: 7,
  PRINT_FAILED: 8,
} as const;

export function describeMt53AutoState(code: number): string {
  switch (code) {
    case 0:
      return 'Idle';
    case 1:
      return 'Receiving data';
    case 2:
      return 'Printing…';
    case 3:
    case 4:
    case 5:
    case 6:
      return 'Printing…';
    case 7:
      return 'Print complete';
    case 8:
      return 'Print failed';
    case 9:
      return 'Media error';
    case 10:
      return 'Paper feed failed';
    case 11:
      return 'Paper jam';
    case 12:
      return 'Data transfer timeout';
    case 13:
      return 'Calibrating color (smart sheet)…';
    case 14:
      return 'Feeding paper…';
    case 15:
      return 'Preheating…';
    case 16:
      return 'Cooling down…';
    default:
      return `Status ${code}`;
  }
}

const HPRT_TRPH_MAGIC = new Uint8Array([0x48, 0x50, 0x52, 0x54, 0x54, 0x52, 0x50, 0x48]); // "HPRTTRPH"
const JPG_TAG = new Uint8Array([0x4a, 0x50, 0x47]); // "JPG"

export function buildMt53CommandPacket(cmd: number, arg = 0): Uint8Array {
  const payload = new Uint8Array(uint16LE(arg));
  const crc = mt53Crc32(payload);
  const packet = new Uint8Array(2 + HPRT_TRPH_MAGIC.length + 1 + 2 + payload.length + 4 + 1);
  let offset = 0;
  packet[offset++] = 0x02;
  packet[offset++] = cmd & 0xff;
  packet.set(HPRT_TRPH_MAGIC, offset);
  offset += HPRT_TRPH_MAGIC.length;
  packet[offset++] = 0x00;
  packet.set(uint16LE(payload.length), offset);
  offset += 2;
  packet.set(payload, offset);
  offset += payload.length;
  packet.set(uint32LE(crc), offset);
  offset += 4;
  packet[offset] = 0x45;
  return packet;
}

export function buildMt53JpegPrintPacket(jpegBytes: Uint8Array): Uint8Array {
  const crc = mt53Crc32(jpegBytes);
  const packet = new Uint8Array(2 + JPG_TAG.length + 4 + jpegBytes.length + 4 + 1);
  let offset = 0;
  packet[offset++] = 0x02;
  packet[offset++] = MT53_CMD.PRINT_IMAGE;
  packet.set(JPG_TAG, offset);
  offset += JPG_TAG.length;
  packet.set(uint32LE(jpegBytes.length), offset);
  offset += 4;
  packet.set(jpegBytes, offset);
  offset += jpegBytes.length;
  packet.set(uint32LE(crc), offset);
  offset += 4;
  packet[offset] = 0x45;
  return packet;
}

export interface Mt53ResponseFrame {
  cmd: number;
  seq: number;
  payload: Uint8Array;
}

export function extractMt53Frames(buffer: Uint8Array): {
  frames: Mt53ResponseFrame[];
  remainder: Uint8Array;
} {
  const frames: Mt53ResponseFrame[] = [];
  let pos = 0;

  while (pos < buffer.length) {
    while (pos < buffer.length && buffer[pos] !== 0x02) {
      pos++;
    }
    if (pos + 5 > buffer.length) {
      break;
    }

    const cmd = buffer[pos + 1];
    const seq = buffer[pos + 2];
    const payloadLen = buffer[pos + 3] + buffer[pos + 4] * 256;
    const totalLen = 5 + payloadLen + 5;

    if (payloadLen > 4096) {
      pos++;
      continue;
    }

    if (pos + totalLen > buffer.length) {
      break;
    }

    if (buffer[pos + totalLen - 1] !== 0x45) {
      pos++;
      continue;
    }

    const payload = buffer.slice(pos + 5, pos + 5 + payloadLen);
    frames.push({ cmd, seq, payload });
    pos += totalLen;
  }

  return { frames, remainder: buffer.slice(pos) };
}

export function decodeFirmwareVersion(payload: Uint8Array): string {
  if (payload.length === 0) return '';
  const parts: string[] = [];
  for (let i = payload.length - 1; i >= 0; i--) {
    const val = payload[i];
    parts.push(i === payload.length - 1 ? String(val) : String(val).padStart(2, '0'));
  }
  return parts.join('.');
}

export function decodeStatusErrorCode(payload: Uint8Array): number {
  if (payload.length < 2) return 0;
  const b0 = payload[0];
  if (b0 & 1) return 1;
  if (b0 & 2) return 2;
  if (b0 & 4) return 3;
  if (b0 & 8) return 4;
  if (b0 & 16) return 5;
  if (b0 & 32) return 6;
  if (b0 & 64) return 7;
  if (b0 & 128) return 8;
  const b1 = payload[1];
  if (b1 & 1) return 9;
  if (b1 & 2) return 10;
  if (b1 & 4) return 11;
  if (b1 & 8) return 12;
  return 0;
}

export interface Mt53BleChannel {
  id: 'ff00' | '18f0' | 'issc';
  label: string;
  serviceUuid: string;
  writeUuid: string;
  notifyUuid: string;
  flowUuid?: string;
}

export const MT53_BLE_CHANNELS: readonly Mt53BleChannel[] = [
  {
    id: 'ff00',
    label: 'FF00 (ff02/ff01+ff03)',
    serviceUuid: '0000ff00-0000-1000-8000-00805f9b34fb',
    writeUuid: '0000ff02-0000-1000-8000-00805f9b34fb',
    notifyUuid: '0000ff01-0000-1000-8000-00805f9b34fb',
    flowUuid: '0000ff03-0000-1000-8000-00805f9b34fb',
  },
  {
    id: '18f0',
    label: '18F0 (2af1/2af0)',
    serviceUuid: '000018f0-0000-1000-8000-00805f9b34fb',
    writeUuid: '00002af1-0000-1000-8000-00805f9b34fb',
    notifyUuid: '00002af0-0000-1000-8000-00805f9b34fb',
  },
  {
    id: 'issc',
    label: 'ISSC UART (8841/1e4d)',
    serviceUuid: '49535343-fe7d-4ae5-8fa9-9fafd205e455',
    writeUuid: '49535343-8841-43f4-a8d4-ecbe34729bb3',
    notifyUuid: '49535343-1e4d-4bd9-ba61-23c647249616',
  },
] as const;

export interface Mt53DeviceInfo {
  name: string;
  channelId: Mt53BleChannel['id'];
  channelLabel: string;
  channelVerified: boolean;
  flowControlActive: boolean;
  flowMtu: number | null;
  battery: number | null;
  firmware: string | null;
}

export interface Mt53PrintOptions {
  onProgress?: (sentBytes: number, totalBytes: number) => void;
  onAutoStatus?: (stateCode: number, label: string) => void;
  onLog?: (entry: string) => void;
  /** Wait for MT53 `0x17` completion (`state === 7`) before resolving. Default `true`. */
  waitForCompletion?: boolean;
  /** Completion wait timeout in ms (matches HeyPhoto's 140s). */
  completionTimeoutMs?: number;
  /** Optional AbortSignal to stop waiting early (e.g. "Send next now"). */
  skipWaitSignal?: AbortSignal;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function blobToMt53JpegBytes(blob: Blob): Promise<Uint8Array> {
  if (blob.type === 'image/jpeg') {
    return new Uint8Array(await blob.arrayBuffer());
  }

  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode queued photo for MT53'));
      el.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D unavailable');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);

    const jpegBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('JPEG encoding failed'))), 'image/jpeg', 0.84);
    });
    return new Uint8Array(await jpegBlob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

export class Mt53BlePrinter {
  readonly device: BluetoothDevice;
  private server: BluetoothRemoteGATTServer | null = null;
  private activeChannel: Mt53BleChannel | null = null;
  private writeChar: BluetoothRemoteGATTCharacteristic | null = null;
  private notifyChar: BluetoothRemoteGATTCharacteristic | null = null;
  private flowChar: BluetoothRemoteGATTCharacteristic | null = null;
  private rxBuffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0);

  // Hardware flow-control state from `0000ff03`
  private flowActive = false;
  private flowMtu = 0;
  private flowCredits = 0;
  private creditWaiters: Array<() => void> = [];
  private mtuWaiters: Array<() => void> = [];

  private frameListeners = new Set<(frame: Mt53ResponseFrame) => void>();
  private disconnectCallbacks = new Set<() => void>();
  private logCallbacks = new Set<(entry: string) => void>();

  private boundDataNotifyHandler: (event: Event) => void;
  private boundFlowNotifyHandler: (event: Event) => void;
  private boundDisconnectHandler: () => void;

  private constructor(device: BluetoothDevice) {
    this.device = device;
    this.boundDataNotifyHandler = this.handleDataNotification.bind(this);
    this.boundFlowNotifyHandler = this.handleFlowNotification.bind(this);
    this.boundDisconnectHandler = this.handleGattDisconnected.bind(this);
  }

  static async requestPrinter(): Promise<Mt53BlePrinter> {
    if (typeof navigator === 'undefined' || !navigator.bluetooth) {
      throw new Error('Web Bluetooth is not available in this browser.');
    }

    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'MT53' }, { namePrefix: 'HPRT' }, { namePrefix: 'ZP200' }],
      optionalServices: MT53_BLE_CHANNELS.map((c) => c.serviceUuid),
    });

    return new Mt53BlePrinter(device);
  }

  onDisconnected(cb: () => void): () => void {
    this.disconnectCallbacks.add(cb);
    return () => {
      this.disconnectCallbacks.delete(cb);
    };
  }

  onLog(cb: (entry: string) => void): () => void {
    this.logCallbacks.add(cb);
    return () => {
      this.logCallbacks.delete(cb);
    };
  }

  private emitLog(entry: string) {
    this.logCallbacks.forEach((cb) => cb(entry));
  }

  private wakeAllWaiters() {
    const cw = this.creditWaiters.splice(0);
    cw.forEach((fn) => fn());
    const mw = this.mtuWaiters.splice(0);
    mw.forEach((fn) => fn());
  }

  private handleGattDisconnected() {
    this.cleanupChars();
    this.server = null;
    this.wakeAllWaiters();
    this.disconnectCallbacks.forEach((cb) => cb());
  }

  private handleFlowNotification(event: Event) {
    const target = event.target as BluetoothRemoteGATTCharacteristic | null;
    const value = target?.value;
    if (!value || value.byteLength === 0) return;

    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const kind = bytes[0];
    this.flowActive = true;

    if (kind === 0x02 && bytes.length >= 3) {
      const mtu = bytes[1] | (bytes[2] << 8);
      if (mtu > 0) {
        this.flowMtu = mtu;
        this.emitLog(`ff03 MTU=${mtu}`);
        const mw = this.mtuWaiters.splice(0);
        mw.forEach((fn) => fn());
      }
      return;
    }

    if (kind === 0x01 && bytes.length >= 2) {
      const grant = bytes[1];
      this.flowCredits = Math.min(this.flowCredits + grant, 40);
      const cw = this.creditWaiters.splice(0);
      cw.forEach((fn) => fn());
      return;
    }

    this.emitLog(`ff03 raw: ${toHex(bytes)}`);
  }

  private handleDataNotification(event: Event) {
    const target = event.target as BluetoothRemoteGATTCharacteristic | null;
    const value = target?.value;
    if (!value || value.byteLength === 0) return;

    const chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    this.emitLog(`rx: ${toHex(chunk)}`);
    this.rxBuffer = concatBytes(this.rxBuffer, chunk);
    const { frames, remainder } = extractMt53Frames(this.rxBuffer);
    this.rxBuffer = remainder;

    for (const frame of frames) {
      this.frameListeners.forEach((listener) => listener(frame));
    }
  }

  private cleanupChars() {
    if (this.notifyChar) {
      this.notifyChar.removeEventListener('characteristicvaluechanged', this.boundDataNotifyHandler);
      this.notifyChar.stopNotifications().catch(() => {});
      this.notifyChar = null;
    }
    if (this.flowChar) {
      this.flowChar.removeEventListener('characteristicvaluechanged', this.boundFlowNotifyHandler);
      this.flowChar.stopNotifications().catch(() => {});
      this.flowChar = null;
    }
    this.writeChar = null;
    this.rxBuffer = new Uint8Array(0);
    this.flowActive = false;
    this.flowMtu = 0;
    this.flowCredits = 0;
  }

  private async bindChannel(channel: Mt53BleChannel): Promise<boolean> {
    if (!this.server) return false;
    this.cleanupChars();

    try {
      const service = await this.server.getPrimaryService(channel.serviceUuid);
      const writeChar = await service.getCharacteristic(channel.writeUuid);

      // Enable data notify first
      try {
        const notifyChar = await service.getCharacteristic(channel.notifyUuid);
        await notifyChar.startNotifications();
        notifyChar.addEventListener('characteristicvaluechanged', this.boundDataNotifyHandler);
        this.notifyChar = notifyChar;
      } catch {
        this.notifyChar = null;
      }

      // Enable hardware flow-control notify (`0000ff03`) if present on this service
      if (channel.flowUuid) {
        try {
          const flowChar = await service.getCharacteristic(channel.flowUuid);
          await flowChar.startNotifications();
          flowChar.addEventListener('characteristicvaluechanged', this.boundFlowNotifyHandler);
          this.flowChar = flowChar;
          // Give the printer up to 600ms to push its initial [0x02, mtu] + [0x01, credits] frames
          await this.waitForFlowMtu(600);
        } catch {
          this.flowChar = null;
        }
      }

      this.writeChar = writeChar;
      this.activeChannel = channel;
      this.emitLog(
        `bound ${channel.id.toUpperCase()} (flow=${this.flowActive ? `mtu:${this.flowMtu},cr:${this.flowCredits}` : 'none'})`
      );
      return true;
    } catch {
      return false;
    }
  }

  private waitForFlowMtu(timeoutMs: number): Promise<void> {
    if (this.flowMtu > 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.mtuWaiters = this.mtuWaiters.filter((fn) => fn !== done);
        resolve();
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.mtuWaiters.push(done);
    });
  }

  private waitForFlowCredit(timeoutMs = 5000): Promise<boolean> {
    if (!this.flowActive || this.flowCredits > 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.creditWaiters = this.creditWaiters.filter((fn) => fn !== done);
        resolve(false);
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve(this.flowCredits > 0 && Boolean(this.server?.connected));
      };
      this.creditWaiters.push(done);
    });
  }

  private waitForFrame(expectedCmd: number, timeoutMs = 1500): Promise<Mt53ResponseFrame | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.frameListeners.delete(listener);
        resolve(null);
      }, timeoutMs);

      const listener = (frame: Mt53ResponseFrame) => {
        if (frame.cmd === expectedCmd) {
          clearTimeout(timer);
          this.frameListeners.delete(listener);
          resolve(frame);
        }
      };

      this.frameListeners.add(listener);
    });
  }

  /**
   * Writes data respecting HPRT's `0000ff03` credit-based flow control when active.
   * Uses the full printer-advertised MTU (up to 509B, Chrome's max GATT write payload) and
   * automatically steps down chunk size if the host OS rejects an oversized write.
   */
  private async writeRaw(data: Uint8Array, onProgress?: (sent: number, total: number) => void): Promise<void> {
    const ch = this.writeChar;
    if (!ch) throw new Error('MT53 write characteristic is not bound.');

    let chunkSize = this.flowMtu > 0 ? Math.max(20, Math.min(this.flowMtu, 509)) : 244;
    const useWithoutResponse =
      this.flowActive && Boolean(ch.properties.writeWithoutResponse) && typeof ch.writeValueWithoutResponse === 'function';

    let sent = 0;
    while (sent < data.length) {
      if (this.flowActive && this.flowCredits <= 0) {
        const ok = await this.waitForFlowCredit(5000);
        if (!ok) {
          throw new Error('MT53 flow-control credit timeout (printer stopped granting BLE credits).');
        }
      }

      const end = Math.min(sent + chunkSize, data.length);
      const slice = data.slice(sent, end);

      try {
        if (useWithoutResponse) {
          await ch.writeValueWithoutResponse(slice);
        } else if (typeof ch.writeValueWithResponse === 'function' && ch.properties.write) {
          await ch.writeValueWithResponse(slice);
        } else if (typeof ch.writeValueWithoutResponse === 'function') {
          await ch.writeValueWithoutResponse(slice);
          await sleep(15);
        } else {
          await ch.writeValue(slice);
        }
      } catch (err) {
        // If the OS rejected the write size (MTU exceeded), step down and retry this chunk.
        if (chunkSize > 180) {
          chunkSize = 180;
          this.emitLog(`MTU step-down -> ${chunkSize}B`);
          continue;
        }
        if (chunkSize > 20) {
          chunkSize = 20;
          this.emitLog(`MTU step-down -> ${chunkSize}B`);
          continue;
        }
        throw err;
      }

      if (this.flowActive && this.flowCredits > 0) {
        this.flowCredits--;
      }

      sent = end;
      onProgress?.(sent, data.length);
    }
  }

  async connect(): Promise<Mt53DeviceInfo> {
    if (!this.device.gatt) {
      throw new Error('Selected device does not support GATT.');
    }

    this.device.addEventListener('gattserverdisconnected', this.boundDisconnectHandler);
    this.server = await this.device.gatt.connect();

    let fallbackChannel: Mt53BleChannel | null = null;
    let verified = false;
    let battery: number | null = null;
    let firmware: string | null = null;

    for (const channel of MT53_BLE_CHANNELS) {
      const ok = await this.bindChannel(channel);
      if (!ok) continue;
      if (!fallbackChannel) fallbackChannel = channel;

      const respPromise = this.waitForFrame(MT53_RESP.BATTERY, 1500);
      await this.writeRaw(buildMt53CommandPacket(MT53_CMD.BATTERY)).catch(() => {});
      const resp = await respPromise;
      if (resp && resp.payload.length > 0) {
        battery = resp.payload[0];
        verified = true;
        this.emitLog(`verified ${channel.id.toUpperCase()}: battery=${battery}%`);
        break;
      }
    }

    if (!verified && fallbackChannel) {
      await this.bindChannel(fallbackChannel);
    }

    if (!this.activeChannel || !this.writeChar) {
      throw new Error('No compatible BLE UART service was found on this MT53.');
    }

    if (verified) {
      const fwPromise = this.waitForFrame(MT53_RESP.FIRMWARE_VERSION, 1500);
      await this.writeRaw(buildMt53CommandPacket(MT53_CMD.FIRMWARE_VERSION)).catch(() => {});
      const fwResp = await fwPromise;
      if (fwResp && fwResp.payload.length > 0) {
        firmware = decodeFirmwareVersion(fwResp.payload);
        this.emitLog(`firmware=${firmware}`);
      }
    }

    return {
      name: this.device.name ?? 'MT53',
      channelId: this.activeChannel.id,
      channelLabel: this.activeChannel.label,
      channelVerified: verified,
      flowControlActive: this.flowActive,
      flowMtu: this.flowMtu > 0 ? this.flowMtu : null,
      battery,
      firmware,
    };
  }

  async selectChannel(channelId: Mt53BleChannel['id']): Promise<Mt53DeviceInfo> {
    const target = MT53_BLE_CHANNELS.find((c) => c.id === channelId);
    if (!target) throw new Error(`Unknown channel ${channelId}`);
    const ok = await this.bindChannel(target);
    if (!ok) throw new Error(`Channel ${target.label} is not available on this device.`);

    let battery: number | null = null;
    let firmware: string | null = null;
    let verified = false;

    const respPromise = this.waitForFrame(MT53_RESP.BATTERY, 1500);
    await this.writeRaw(buildMt53CommandPacket(MT53_CMD.BATTERY)).catch(() => {});
    const resp = await respPromise;
    if (resp && resp.payload.length > 0) {
      battery = resp.payload[0];
      verified = true;
      const fwPromise = this.waitForFrame(MT53_RESP.FIRMWARE_VERSION, 1500);
      await this.writeRaw(buildMt53CommandPacket(MT53_CMD.FIRMWARE_VERSION)).catch(() => {});
      const fwResp = await fwPromise;
      if (fwResp && fwResp.payload.length > 0) {
        firmware = decodeFirmwareVersion(fwResp.payload);
      }
    }

    return {
      name: this.device.name ?? 'MT53',
      channelId: target.id,
      channelLabel: target.label,
      channelVerified: verified,
      flowControlActive: this.flowActive,
      flowMtu: this.flowMtu > 0 ? this.flowMtu : null,
      battery,
      firmware,
    };
  }

  async printJpeg(jpegBytes: Uint8Array, options: Mt53PrintOptions = {}): Promise<void> {
    const {
      onProgress,
      onAutoStatus,
      waitForCompletion = true,
      completionTimeoutMs = 140_000,
      skipWaitSignal,
    } = options;
    const packet = buildMt53JpegPrintPacket(jpegBytes);
    this.emitLog(`tx JPG packet: ${packet.length}B (jpeg=${jpegBytes.length}B)`);

    let sawPrintActivity = false;
    let completed = false;
    let failedError: string | null = null;
    let settleCompletion: ((err?: Error) => void) | null = null;

    const statusListener = (frame: Mt53ResponseFrame) => {
      if (frame.cmd === MT53_RESP.AUTO_STATUS && frame.payload.length > 0) {
        const stateCode = frame.payload[0];
        const label = describeMt53AutoState(stateCode);
        this.emitLog(`autoStatus=${stateCode} (${label})`);
        onAutoStatus?.(stateCode, label);

        if (stateCode >= MT53_AUTO_PRINT_STATE.PREPARING && stateCode <= MT53_AUTO_PRINT_STATE.PRINTING_6) {
          sawPrintActivity = true;
        }

        if (stateCode === MT53_AUTO_PRINT_STATE.PRINT_COMPLETE) {
          completed = true;
          settleCompletion?.();
        } else if (stateCode === MT53_AUTO_PRINT_STATE.PRINT_FAILED) {
          const errCode = frame.payload.length >= 5 ? decodeStatusErrorCode(frame.payload.slice(1)) : 0;
          failedError = errCode ? `MT53 print error code ${errCode}` : 'MT53 reported print failed';
          settleCompletion?.(new Error(failedError));
        }
      }
    };

    this.frameListeners.add(statusListener);
    try {
      await this.writeRaw(packet, onProgress);

      if (failedError) {
        throw new Error(failedError);
      }

      if (!waitForCompletion || completed) {
        return;
      }

      // Wait for MT53 `0x17` state === 7 (print complete) before advancing the queue
      await new Promise<void>((resolve, reject) => {
        const onSkip = () => {
          cleanup();
          this.emitLog('wait skipped by user');
          resolve();
        };

        const onDisconnect = () => {
          cleanup();
          reject(new Error('MT53 disconnected while printing.'));
        };

        const timer = setTimeout(() => {
          cleanup();
          this.emitLog(
            sawPrintActivity
              ? 'completion wait timed out after 140s — advancing'
              : 'no 0x17 status received — advancing after timeout'
          );
          resolve();
        }, completionTimeoutMs);

        const cleanup = () => {
          clearTimeout(timer);
          settleCompletion = null;
          skipWaitSignal?.removeEventListener('abort', onSkip);
          this.disconnectCallbacks.delete(onDisconnect);
        };

        settleCompletion = (err?: Error) => {
          cleanup();
          if (err) reject(err);
          else resolve();
        };

        if (skipWaitSignal?.aborted) {
          onSkip();
          return;
        }

        skipWaitSignal?.addEventListener('abort', onSkip, { once: true });
        this.disconnectCallbacks.add(onDisconnect);
      });
    } finally {
      this.frameListeners.delete(statusListener);
    }
  }

  async disconnect(): Promise<void> {
    this.device.removeEventListener('gattserverdisconnected', this.boundDisconnectHandler);
    this.cleanupChars();
    this.wakeAllWaiters();
    if (this.server?.connected) {
      this.server.disconnect();
    }
    this.server = null;
  }
}
