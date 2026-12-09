import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { applyFilter, countBySeal } from '../lib/format.js';

export function useDashboard(token, screen, onUnauthorized, isManager = true) {
  const [connection, setConnection] = useState('online');
  const [notice, setNotice] = useState(null);
  const [latest, setLatest] = useState(null);
  const [readings, setReadings] = useState([]);
  const [previsao, setPrevisao] = useState(null);
  const [deviceAssigned, setDeviceAssigned] = useState(null);
  const [lotes, setLotes] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [filter, setFilter] = useState('todos');
  const [audit, setAudit] = useState(null);
  const [metric, setMetric] = useState('temperature_c');
  const [listRevision, setListRevision] = useState(0);
  const [auditRevision, setAuditRevision] = useState(0);
  const screenRef = useRef(screen);
  const connectionRef = useRef(connection);
  const previsaoPedidoRef = useRef(0);
  screenRef.current = screen;
  connectionRef.current = connection;

  const fail = useCallback((error) => {
    if (error.status === 401) {
      onUnauthorized();
      return true;
    }
    return false;
  }, [onUnauthorized]);

  const reloadLotes = useCallback(async () => {
    try {
      const data = await api('/api/v1/lotes', { token });
      setLotes(data.lotes || []);
    } catch (error) {
      if (!fail(error)) setNotice({ text: error.message, error: true });
    }
  }, [token, fail]);

  const loadAudit = useCallback(async (loteId) => {
    if (!loteId) {
      setAudit(null);
      return;
    }
    try {
      const data = await api(`/api/v1/lotes/${loteId}/qualidade`, { token });
      setAudit(data);
    } catch (error) {
      if (!fail(error)) setNotice({ text: error.message, error: true });
    }
  }, [token, fail]);

  const refreshLotsAndQuality = useCallback(async () => {
    try {
      const data = await api('/api/v1/lotes', { token });
      const currentLotes = Array.isArray(data.lotes) ? data.lotes : [];
      setLotes(currentLotes);

      // Sempre recalcula o lote aberto para a tabela acompanhar a leitura ao vivo,
      // mesmo quando outro lote finalizado está selecionado na inspeção.
      const activeLote = currentLotes.find((lote) => !lote.data_fim);
      if (activeLote) {
        const activeAudit = await api(`/api/v1/lotes/${activeLote.id_lote}/qualidade`, { token });
        if (activeLote.id_lote === selectedId) setAudit(activeAudit);
      }

      if (selectedId && selectedId !== activeLote?.id_lote) {
        await loadAudit(selectedId);
      }

      const refreshed = await api('/api/v1/lotes', { token });
      setLotes(Array.isArray(refreshed.lotes) ? refreshed.lotes : []);
    } catch (error) {
      if (!fail(error)) setNotice({ text: error.message, error: true });
    }
  }, [token, selectedId, loadAudit, fail]);

  const refresh = useCallback(async () => {
    try {
      const [latestBody, historyBody, devicesBody] = await Promise.all([
        api('/api/v1/readings/latest', { token }),
        api('/api/v1/readings?limit=50', { token }),
        api('/api/v1/devices', { token }),
      ]);
      const latestReading = latestBody.reading || null;
      setLatest(latestReading);
      setReadings(Array.isArray(historyBody.readings) ? [...historyBody.readings].reverse() : []);
      setDeviceAssigned(Array.isArray(devicesBody.devices) && devicesBody.devices.length > 0);
      const readingAgeMs = latestReading ? Date.now() - new Date(latestReading.received_at || latestReading.timestamp).getTime() : Infinity;
      setConnection((current) => (current === 'usb' ? 'usb' : readingAgeMs <= 30000 ? 'online' : 'stale'));
      setNotice(null);

      // Previsão da IA: falha aqui não deve derrubar o restante do painel.
      // O contador descarta uma resposta lenta que chegue depois de uma consulta mais nova.
      const pedido = ++previsaoPedidoRef.current;
      const deviceId = latestReading?.device_id || devicesBody.devices?.[0]?.device_id;
      if (deviceId) {
        api(`/api/v1/devices/${encodeURIComponent(deviceId)}/previsao`, { token })
          .then((dados) => { if (pedido === previsaoPedidoRef.current) setPrevisao(dados); })
          .catch((error) => {
            if (fail(error) || pedido !== previsaoPedidoRef.current) return;
            setPrevisao({ status: 'indisponivel', device_id: deviceId, motivo: error.message });
          });
      } else {
        setPrevisao(null);
      }
    } catch (error) {
      if (fail(error)) return;
      setConnection((current) => (current === 'usb' ? 'usb' : 'offline'));
      setNotice({ text: error.message, error: true });
      // Sem conexão, a última previsão envelhece: não deixa um "Sem risco previsto" antigo na tela.
      previsaoPedidoRef.current += 1;
      setPrevisao((atual) => (atual ? { status: 'indisponivel', device_id: atual.device_id, motivo: 'Sem conexão com o servidor.' } : null));
    }
  }, [token, fail]);

  useEffect(() => {
    reloadLotes();
  }, [reloadLotes, listRevision]);

  useEffect(() => {
    if (isManager) refresh();
    const timer = setInterval(async () => {
      const activeScreen = screenRef.current;
      if (isManager && activeScreen === 'dashboard') {
        refresh();
        await refreshLotsAndQuality();
      } else if (activeScreen === 'lotes') {
        // Recalcula a etapa aberta também na Gestão de Lotes (inclui operadores).
        // A API persiste o percentual calculado e a tabela reflete as novas leituras.
        await refreshLotsAndQuality();
      }
    }, 10000);
    return () => clearInterval(timer);
  }, [refresh, refreshLotsAndQuality, isManager]);

  useEffect(() => {
    const visible = applyFilter(lotes, filter);
    setSelectedId((current) => {
      if (!visible.length) return null;
      return visible.some((lote) => lote.id_lote === current) ? current : visible[0].id_lote;
    });
  }, [lotes, filter]);

  useEffect(() => {
    loadAudit(selectedId);
  }, [selectedId, auditRevision, loadAudit]);

  useEffect(() => {
    function sync() {
      if (connectionRef.current === 'usb') return;
      setConnection(navigator.onLine ? 'online' : 'offline');
    }
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => {
      window.removeEventListener('online', sync);
      window.removeEventListener('offline', sync);
    };
  }, []);

  async function changeStage(lote, nextStage) {
    if (nextStage === 'estoque') {
      await api(`/api/v1/lotes/${lote.id_lote}/colher`, { method: 'POST', token });
      setNotice({ text: `Lote ${lote.codigo_lote} colhido. O monitoramento segue na câmara fria.`, error: false });
    } else if (nextStage === 'encerrar') {
      await api(`/api/v1/lotes/${lote.id_lote}/encerrar`, { method: 'POST', token });
      setNotice({ text: `Lote ${lote.codigo_lote} encerrado. Os valores e o resultado do selo foram congelados.`, error: false });
    } else {
      await api(`/api/v1/lotes/${lote.id_lote}`, {
        method: 'PATCH',
        token,
        body: { etapa_atual: 'pomar' },
      });
      setNotice({ text: `Lote ${lote.codigo_lote} retornou ao pomar.`, error: false });
    }
    await reloadLotes();
    setAuditRevision((current) => current + 1);
  }

  function showUsbReading(reading) {
    setConnection('usb');
    setDeviceAssigned(true);
    setLatest({
      ...reading,
      device_id: reading.device_id || 'esp32c3-01',
      timestamp: new Date().toISOString(),
      last_seen_at: new Date().toISOString(),
      source: 'usb',
    });
    setNotice({ text: 'ESP32 conectada pelo cabo USB. A telemetria ao vivo está ativa.', error: false });
    setAuditRevision((current) => current + 1);
  }

  async function recalculate() {
    await loadAudit(selectedId);
    await reloadLotes();
  }

  const visible = applyFilter(lotes, filter);

  return {
    connection,
    notice,
    latest,
    readings,
    previsao,
    deviceAssigned,
    lotes: visible,
    allLotes: lotes,
    counts: countBySeal(lotes),
    selectedId,
    setSelectedId,
    filter,
    setFilter,
    audit,
    metric,
    setMetric,
    refresh,
    reloadLotes,
    recalculate,
    changeStage,
    showUsbReading,
    bump: () => {
      setListRevision((current) => current + 1);
      setAuditRevision((current) => current + 1);
    },
  };
}
