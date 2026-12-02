import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { formatDate } from '../lib/format.js';

export default function DevicesView({ token, onPair, onClaimed, pairingRevision = 0, serialConnected = false, onNotice, isManager = false, currentUsername = '' }) {
  const [devices, setDevices] = useState([]);
  const [pairingCode, setPairingCode] = useState('');
  const [expiresAt, setExpiresAt] = useState(null);
  const [shareUser, setShareUser] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [users, setUsers] = useState([]);

  const reload = useCallback(async () => {
    try {
      const response = await api(isManager ? '/api/v1/devices?administrar=true' : '/api/v1/devices', { token });
      setDevices(response.devices || []);
    } catch (err) {
      setError(err.message);
    }
  }, [isManager, token]);

  useEffect(() => { reload(); }, [reload, pairingRevision]);

  const reloadUsers = useCallback(async () => {
    if (!isManager) return;
    try {
      const response = await api('/api/v1/users', { token });
      setUsers(response.users || []);
    } catch (err) {
      setError(err.message);
    }
  }, [isManager, token]);

  useEffect(() => { reloadUsers(); }, [reloadUsers]);

  async function updateRole(username, role) {
    setBusy(true);
    setError('');
    try {
      await api(`/api/v1/users/${encodeURIComponent(username)}/role`, {
        method: 'PATCH', token, body: { role },
      });
      onNotice(`Perfil de ${username} atualizado para ${role}.`);
      await reloadUsers();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function createPairing() {
    setBusy(true);
    setError('');
    try {
      const response = await api('/api/v1/device-pairings', { method: 'POST', token });
      setPairingCode(response.pairing_code);
      setExpiresAt(response.expires_at);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function shareDevice(deviceId) {
    const username = String(shareUser[deviceId] || '').trim();
    if (!username) return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/v1/devices/${encodeURIComponent(deviceId)}/shares`, {
        method: 'POST', token, body: { username },
      });
      setShareUser((current) => ({ ...current, [deviceId]: '' }));
      onNotice(`Acesso ao dispositivo ${deviceId} compartilhado com ${username}.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function unlinkDevice(device) {
    const confirmed = window.confirm(
      `Desvincular ${device.device_id}? O acesso desta e das demais contas será removido, mas o cadastro e o histórico de leituras serão preservados. Depois, outra conta poderá parear a ESP32.`
    );
    if (!confirmed) return;

    setBusy(true);
    setError('');
    try {
      await api(`/api/v1/devices/${encodeURIComponent(device.device_id)}`, {
        method: 'DELETE', token,
      });
      setPairingCode('');
      setExpiresAt(null);
      onNotice(`Dispositivo ${device.device_id} desvinculado. O histórico foi preservado e a ESP32 pode ser pareada por outra conta.`);
      await reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function claimDevice(device) {
    setBusy(true);
    setError('');
    try {
      await api(`/api/v1/devices/${encodeURIComponent(device.device_id)}/claim`, {
        method: 'POST', token,
      });
      onNotice(`ESP32 ${device.device_id} vinculada à conta ${currentUsername}.`);
      await reload();
      await onClaimed?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="devices-page">
      <header className="devices-heading">
        <div>
          <span className="eyebrow">CENTRAIS DE SENSORES</span>
          <h1>Dispositivos</h1>
          <p>Adicione uma ESP32 à sua conta ou compartilhe o acesso a uma central já cadastrada.</p>
        </div>
      </header>

      {error ? <p className="device-error" role="alert">{error}</p> : null}

      <section className="device-panel">
        <div className="device-panel-heading">
          <div>
            <h2>Centrais cadastradas</h2>
            <p>Gestores podem consultar a conta proprietária e liberar uma central para pareamento em outra conta.</p>
          </div>
          <button className="primary-btn" type="button" onClick={reload} disabled={busy}>Atualizar lista</button>
        </div>
        {devices.length ? (
          <div className="device-list">
            {devices.map((device) => (
              <article className="device-row" key={device.device_id}>
                <div className="device-row-main">
                  <span className="device-icon" aria-hidden="true">⌁</span>
                  <div>
                    <strong>{device.name || 'Central de sensores'}</strong>
                    <code>{device.device_id}</code>
                    <small>Último contato: {formatDate(device.last_seen_at)}</small>
                  </div>
                </div>
                {device.is_owner ? (
                  <div className="device-share-form">
                    <label htmlFor={`share-${device.device_id}`}>Compartilhar central e lotes com usuário</label>
                    <div>
                      <input
                        id={`share-${device.device_id}`}
                        value={shareUser[device.device_id] || ''}
                        onChange={(event) => setShareUser((current) => ({ ...current, [device.device_id]: event.target.value }))}
                        placeholder="nome de usuário"
                        autoComplete="off"
                      />
                      <button type="button" onClick={() => shareDevice(device.device_id)} disabled={busy || !shareUser[device.device_id]?.trim()}>
                        Compartilhar
                      </button>
                    </div>
                    <small>Libera consulta das métricas e o gerenciamento dos lotes desta central, sem transferir a propriedade da ESP32.</small>
                  </div>
                ) : (
                  <div className="device-shared-tag">
                    <span>{device.owner_username ? `Proprietário: ${device.owner_username}` : 'Sem proprietário · disponível para vínculo'}</span>
                    {isManager && !device.owner_username ? (
                      <button className="secondary-btn" type="button" onClick={() => claimDevice(device)} disabled={busy}>
                        Vincular à minha conta
                      </button>
                    ) : null}
                  </div>
                )}
                {isManager && device.owner_username ? (
                  <div className="device-unlink-action">
                    <button className="unlink-device-btn" type="button" onClick={() => unlinkDevice(device)} disabled={busy}>
                      Desvincular e liberar ESP32
                    </button>
                    <small>Remove os acessos das contas, preserva o histórico e permite parear a central em outra conta.</small>
                  </div>
                ) : null}
              </article>
            ))}
          </div>
        ) : (
          <div className="device-empty">Sua conta ainda não tem uma central vinculada.</div>
        )}
      </section>

      {isManager ? <section className="device-panel team-panel">
        <div className="device-panel-heading">
          <div>
            <h2>Perfis da equipe</h2>
            <p>Confira os perfis escolhidos no cadastro. Gestores também podem ajustá-los por aqui.</p>
          </div>
          <button className="primary-btn" type="button" onClick={reloadUsers} disabled={busy}>Atualizar usuários</button>
        </div>
        <div className="team-list">
          {users.map((user) => <div className="team-row" key={user.username}>
            <strong>{user.username}</strong>
            <span>{user.role === 'gestor' ? 'Gestor' : 'Operador'}</span>
            {user.username === currentUsername
              ? <small>Seu próprio perfil</small>
              : <select aria-label={`Perfil de ${user.username}`} value={user.role} disabled={busy}
                  onChange={(event) => updateRole(user.username, event.target.value)}>
                  <option value="operador">Operador</option>
                  <option value="gestor">Gestor</option>
                </select>}
          </div>)}
          {!users.length ? <p className="device-empty">Nenhuma conta encontrada.</p> : null}
        </div>
        <p className="device-note">Compartilhe a central com a conta operadora para que ela veja e gerencie os lotes vinculados. A propriedade e o vínculo da placa não mudam.</p>
      </section> : null}

      <section className="device-panel pairing-panel">
        <span className="eyebrow">NOVO DISPOSITIVO</span>
        <h2>Parear uma ESP32 por USB</h2>
        <p>Gere um código temporário, conecte a ESP32-C3 por USB e envie o código. A placa precisa estar ligada ao Wi-Fi e com o firmware de pareamento atualizado.</p>
        <div className="pairing-actions">
          <button className="primary-btn" type="button" onClick={createPairing} disabled={busy}>
            {pairingCode ? 'Gerar outro código' : 'Gerar código de pareamento'}
          </button>
          {pairingCode ? (
            <button className="secondary-btn" type="button" onClick={() => onPair(pairingCode)} disabled={busy || serialConnected}>
              {serialConnected ? 'USB já aberta' : 'Conectar USB e parear'}
            </button>
          ) : null}
        </div>
        {pairingCode ? (
          <div className="pairing-code-box">
            <span>Código válido até {formatDate(expiresAt)}</span>
            <strong>{pairingCode}</strong>
            <small>Use apenas na ESP32 que você está adicionando. O código expira em 10 minutos e só pode ser usado uma vez.</small>
          </div>
        ) : null}
        <ol className="pairing-steps">
          <li>Configure um identificador único para a ESP32 e a chave do dispositivo no arquivo local de credenciais.</li>
          <li>Grave o firmware atualizado e deixe a placa conectada ao Wi-Fi.</li>
          <li>Gere o código, clique em “Conectar USB e parear” e selecione a porta da ESP32.</li>
        </ol>
        <p className="device-note">Use o pareamento por USB para registrar uma central nova. Para uma central já cadastrada e sem proprietário, o Gestor pode vinculá-la à própria conta na lista acima.</p>
        {serialConnected ? <p className="device-note">A conexão USB desta aba está aberta. Para tentar novamente, clique em “Desconectar USB” no topo, gere um código novo e conecte a placa uma única vez.</p> : null}
      </section>
    </main>
  );
}
