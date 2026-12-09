import { useState } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import Brand from './Brand.jsx';
import ChatWidget from './ChatWidget.jsx';
import DashboardView from './DashboardView.jsx';
import DevicesView from './DevicesView.jsx';
import InstallButton from './InstallButton.jsx';
import LotesView from './LotesView.jsx';
import { useNotice } from './Notice.jsx';
import { useSerial } from '../hooks/useSerial.js';
import { useDashboard } from '../hooks/useDashboard.js';

export default function AppShell({ token, profile, onLogout }) {
  const isManager = profile.role === 'gestor';
  const [screen, setScreen] = useState(isManager ? 'dashboard' : 'lotes');
  const [pairingRevision, setPairingRevision] = useState(0);
  const notify = useNotice();
  const dashboard = useDashboard(token, screen, onLogout, isManager);
  const serial = useSerial(async (reading) => {
    dashboard.showUsbReading(reading);
  }, (event) => {
    if (event.status === 'success') {
      notify(`Dispositivo ${event.device_id} pareado à sua conta.`);
      setPairingRevision((revision) => revision + 1);
    } else {
      notify(event.message || 'Não foi possível parear o dispositivo.', true);
    }
  });

  async function changeStage(lote, nextStage) {
    try {
      await dashboard.changeStage(lote, nextStage);
    } catch (error) {
      if (error.status !== 401) notify(error.message, true);
    }
  }

  const connectionClass = dashboard.connection === 'offline' ? 'offline' : dashboard.connection === 'stale' ? 'stale' : dashboard.connection === 'usb' ? 'usb' : '';
  const connectionLabel = serial.connected ? 'USB aberta' : dashboard.connection === 'usb' ? 'USB conectada' : dashboard.connection === 'offline' ? 'Sem conexão' : dashboard.connection === 'stale' ? 'Leitura desatualizada' : 'Conectado';

  return (
    <Tabs.Root className="app-view" value={screen} onValueChange={setScreen}>
      <header className="topbar">
        <div className="topbar-inner">
          <Brand />
          <Tabs.List className="header-nav" aria-label="Navegação">
            {isManager ? <Tabs.Trigger className="nav-tab" value="dashboard">Painel</Tabs.Trigger> : null}
            <Tabs.Trigger className="nav-tab" value="lotes">Gestão de lotes</Tabs.Trigger>
            {isManager ? <Tabs.Trigger className="nav-tab" value="devices">Dispositivos</Tabs.Trigger> : null}
          </Tabs.List>
          <div className="top-actions">
            <span className="profile-pill">{isManager ? 'Gestor' : 'Operador'} · {profile.username}</span>
            {isManager ? <button className="action-btn usb-btn" type="button" data-connected={serial.connected}
              onClick={() => { if (serial.connected) void serial.disconnect(); else void serial.connect(); }}>
              {serial.connected ? 'Desconectar USB' : 'Conectar cabo USB'}
            </button> : null}
            {isManager ? <InstallButton /> : null}
            <span className={`connection-pill ${connectionClass}`}>
              <i className="connection-dot" />
              <span>{connectionLabel}</span>
            </span>
            <button className="text-button" type="button" onClick={onLogout}>Sair</button>
          </div>
        </div>
      </header>
      {isManager && serial.error ? <p className="notice error" role="alert">{serial.error}</p> : null}
      {isManager ? <Tabs.Content value="dashboard">
        <DashboardView
          reading={dashboard.latest}
          readings={dashboard.readings}
          deviceAssigned={dashboard.deviceAssigned}
          connection={dashboard.connection}
          notice={dashboard.notice}
          metric={dashboard.metric}
          onMetric={dashboard.setMetric}
          onRefresh={() => { dashboard.refresh(); dashboard.recalculate(); }}
          lotes={dashboard.lotes}
          counts={dashboard.counts}
          filter={dashboard.filter}
          onFilter={dashboard.setFilter}
          selectedId={dashboard.selectedId}
          onSelect={dashboard.setSelectedId}
          audit={dashboard.audit}
          onRecalculate={dashboard.recalculate}
          onChangeStage={changeStage}
          previsao={dashboard.previsao}
        />
      </Tabs.Content> : null}
      <Tabs.Content value="lotes">
        <LotesView
          token={token}
          isOperator={!isManager}
          lotes={dashboard.allLotes}
          onChanged={async () => {
            await dashboard.reloadLotes();
            dashboard.bump();
          }}
          onNotice={notify}
        />
      </Tabs.Content>
      {isManager ? <Tabs.Content value="devices">
        <DevicesView
          token={token}
          pairingRevision={pairingRevision}
          serialConnected={serial.connected}
          onClaimed={async () => { await dashboard.refresh(); await dashboard.reloadLotes(); }}
          isManager={isManager}
          currentUsername={profile.username}
          onPair={(code) => { void serial.connect(code); }}
          onNotice={notify}
        />
      </Tabs.Content> : null}
      {isManager ? <ChatWidget token={token} /> : null}
    </Tabs.Root>
  );
}
