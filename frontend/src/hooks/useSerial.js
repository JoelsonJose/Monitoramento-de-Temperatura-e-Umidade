import { useRef, useState } from 'react';

function parseLine(line) {
  const start = line.indexOf('{');
  const end = line.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const data = JSON.parse(line.slice(start, end + 1));
    if (data.event === 'device_pairing') return { pairingEvent: data };
    if (data.temperature_c === undefined || data.humidity_percent === undefined) return null;
    return data;
  } catch {
    return null;
  }
}

export function useSerial(onReading, onPairing) {
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const readingRef = useRef(onReading);
  const pairingRef = useRef(onPairing);
  readingRef.current = onReading;
  pairingRef.current = onPairing;

  async function connect(pairingCode = '') {
    if (!('serial' in navigator)) {
      setError('Este navegador não oferece conexão por cabo USB. Use Chrome, Edge, Opera ou Brave.');
      return;
    }
    try {
      const port = await navigator.serial.requestPort();
      await port.open({ baudRate: 115200 });
      if (typeof pairingCode === 'string' && pairingCode) {
        if (!port.writable) throw new Error('A porta USB não aceita envio de dados.');
        const writer = port.writable.getWriter();
        try {
          await writer.write(new TextEncoder().encode(`PAIR:${pairingCode}\n`));
        } finally {
          writer.releaseLock();
        }
      }
      setConnected(true);
      setError('');
      const decoder = new TextDecoderStream();
      const closed = port.readable.pipeTo(decoder.writable);
      const reader = decoder.readable.getReader();
      let buffer = '';
      closed.catch(() => setConnected(false));
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          const reading = parseLine(line.trim());
          if (reading?.pairingEvent) pairingRef.current?.(reading.pairingEvent);
          else if (reading) readingRef.current(reading);
        }
      }
      setConnected(false);
    } catch (err) {
      if (err?.name !== 'NotFoundError') {
        setError(err?.message || 'Não foi possível abrir a porta da ESP32.');
      }
    }
  }

  return { connected, error, connect };
}
