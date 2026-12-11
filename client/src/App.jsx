import React, { useCallback, useEffect, useState } from 'react';
import { ArrowRight, CheckSquare, PlusCircle, ShieldAlert } from 'lucide-react';
import { apiFetch, getToken, hasPerm, ROLE_DEFAULT_TAB, setToken } from './api.js';
import AuthPage from './components/AuthPage.jsx';
import TopControlDeck from './components/TopControlDeck.jsx';
import ThreeDVisual from './components/ThreeDVisual.jsx';
import PageVisualBanner from './components/PageVisualBanner.jsx';
import AgentTimeline from './components/AgentTimeline.jsx';
import RippleGraphPanel from './components/RippleGraphPanel.jsx';
import DecisionPassportPanel from './components/DecisionPassportPanel.jsx';
import OrdersView from './components/OrdersView.jsx';
import ProcurementView from './components/ProcurementView.jsx';
import InventoryOpsView from './components/InventoryOpsView.jsx';
import FinanceView from './components/FinanceView.jsx';
import AuditChaosView from './components/AuditChaosView.jsx';
import QuickCreateBar from './components/QuickCreateBar.jsx';
import RelateStatsBanner from './components/RelateStatsBanner.jsx';

export default function App() {
  const [user, setUser] = useState(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [activeTab, setActiveTab] = useState('command');
  const [selectedOrderId, setSelectedOrderId] = useState('ORD-2026-001');
  const [justReplannedOrderId, setJustReplannedOrderId] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const [dashboard, setDashboard] = useState(null);
  const [agentStates, setAgentStates] = useState({});
  const [orders, setOrders] = useState([]);
  const [products, setProducts] = useState([]);
  const [inventory, setInventory] = useState([]);
  const [vendorsData, setVendorsData] = useState({ vendors: [], weights: {}, weightHistory: [] });
  const [vehiclesData, setVehiclesData] = useState({ vehicles: [], deliveries: [] });
  const [financeData, setFinanceData] = useState({ budgets: [], payments: [], anomalies: {} });
  const [approvals, setApprovals] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [logs, setLogs] = useState([]);
  const [usersList, setUsersList] = useState([]);
  const [exporters, setExporters] = useState([]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', 'lemon-charcoal');
  }, []);

  // Check existing JWT session; if none, show the dedicated Login / Register page
  useEffect(() => {
    async function initAuth() {
      const existing = getToken();
      if (existing) {
        try {
          const me = await apiFetch('/auth/me');
          setUser(me.user);
          setActiveTab(ROLE_DEFAULT_TAB[me.user.role] || 'command');
        } catch {
          setToken('');
        }
      }
      setAuthChecking(false);
    }
    initAuth();
  }, []);

  const loadAll = useCallback(async () => {
    if (!user) return;
    try {
      const [dash, ords, prods, apps, tsks, lgs, usrs, exps, vends, inv, veh, fin] = await Promise.all([
        apiFetch('/dashboard'),
        apiFetch('/orders'),
        apiFetch('/products'),
        apiFetch('/approvals'),
        apiFetch('/tasks'),
        apiFetch('/logs'),
        apiFetch('/users').catch(() => []),
        apiFetch('/exporters').catch(() => []),
        hasPerm(user, 'vendors:read') ? apiFetch('/vendors') : Promise.resolve({ vendors: [] }),
        hasPerm(user, 'inventory:read') ? apiFetch('/inventory') : Promise.resolve([]),
        hasPerm(user, 'vehicles:read') ? apiFetch('/vehicles') : Promise.resolve({ vehicles: [], deliveries: [] }),
        hasPerm(user, 'finance:read') ? apiFetch('/finance') : Promise.resolve({ budgets: [], payments: [], anomalies: {} }),
      ]);
      setDashboard(dash);
      setAgentStates(dash.agentStates || {});
      setOrders(ords);
      setProducts(prods);
      setApprovals(apps);
      setTasks(tsks);
      setLogs(lgs);
      setUsersList(usrs);
      setExporters(exps);
      setVendorsData(vends);
      setInventory(inv);
      setVehiclesData(veh);
      setFinanceData(fin);
      setRefreshKey((k) => k + 1);
      if (ords.length && !ords.some((o) => o.orderId === selectedOrderId)) {
        setSelectedOrderId(ords[0].orderId);
      }
    } catch (err) {
      console.error('Failed to load workspace data:', err);
    }
  }, [user, selectedOrderId]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!user) return;
    const token = getToken();
    const es = new EventSource(`/api/stream?token=${encodeURIComponent(token)}`);
    es.addEventListener('agent_state', (e) => {
      try {
        setAgentStates(JSON.parse(e.data));
      } catch {}
    });
    es.addEventListener('agent_log', (e) => {
      try {
        const entry = JSON.parse(e.data);
        setLogs((prev) => [entry, ...prev.slice(0, 199)]);
      } catch {}
    });
    es.addEventListener('order_updated', () => {
      loadAll();
    });
    return () => es.close();
  }, [user, loadAll]);

  async function handleSwitchRole(role) {
    try {
      const data = await apiFetch('/auth/demo-switch', {
        method: 'POST',
        body: JSON.stringify({ role }),
      });
      setToken(data.token);
      const me = await apiFetch('/auth/me');
      setUser(me.user);
      setActiveTab(ROLE_DEFAULT_TAB[role] || 'command');
    } catch (err) {
      console.error(err);
    }
  }

  async function handleAuthSuccess(data) {
    setToken(data.token);
    const me = await apiFetch('/auth/me');
    setUser(me.user);
    setActiveTab(ROLE_DEFAULT_TAB[me.user.role] || 'command');
  }

  function handleLogout() {
    setToken('');
    setUser(null);
  }

  if (authChecking) {
    return null;
  }

  if (!user) {
    return <AuthPage onAuthSuccess={handleAuthSuccess} />;
  }

  const pendingApprovals = approvals.filter((a) => a.status === 'pending');
  const selectedOrder = orders.find((o) => o.orderId === selectedOrderId) || orders[0];
  const selectedApproval = pendingApprovals.find((a) => a.orderId === selectedOrder?.orderId) || null;
  const inventoryMaterials = inventory.length ? inventory : [];

  const navItems = [
    { id: 'command', label: 'Overview', show: true },
    { id: 'approvals', label: 'Approvals', badge: pendingApprovals.length, show: true },
    { id: 'orders', label: 'Orders', show: true },
    { id: 'procurement', label: 'Suppliers', show: hasPerm(user, 'vendors:read') },
    { id: 'operations', label: 'Warehouse', show: hasPerm(user, 'inventory:read') },
    { id: 'finance', label: 'Finance', show: hasPerm(user, 'finance:read') },
    { id: 'audit', label: 'Activity', show: true },
  ].filter((n) => n.show);

  return (
    <div className="page-wrap">
      {/* Subtle Soundora-style Flowing Lavender + Lemon Wave Canvas */}
      <svg className="wave-backdrop" viewBox="0 0 1440 700" preserveAspectRatio="none" aria-hidden="true">
        <path
          d="M0,190 C320,80 640,290 1020,140 C1230,60 1360,120 1440,80 L1440,0 L0,0 Z"
          fill="rgba(166, 107, 255, 0.1)"
        />
        <path
          d="M0,620 C360,520 720,690 1120,560 C1280,505 1380,560 1440,520 L1440,700 L0,700 Z"
          fill="rgba(255, 242, 26, 0.14)"
        />
      </svg>

      <TopControlDeck
        user={user}
        navItems={navItems}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        dashboard={dashboard}
        onSwitchRole={handleSwitchRole}
        onLogout={handleLogout}
        onRefreshAll={loadAll}
      />

      <main className="main-shell">
        <QuickCreateBar
          user={user}
          usersList={usersList}
          exporters={exporters}
          vendors={vendorsData.vendors}
          vehicles={vehiclesData.vehicles}
          materials={inventoryMaterials}
          onRefresh={loadAll}
        />

        <RelateStatsBanner refreshKey={refreshKey} />

        {/* Editorial Hero Summary Banner (only on Overview) */}
        {activeTab === 'command' && (
          <section className="hero-bento" aria-label="Workspace Summary">
            <div>
              <div className="badge badge-info" style={{ marginBottom: '0.65rem' }}>
                {user.role.toUpperCase()} WORKSPACE
              </div>
              <h1 className="font-display" style={{ fontSize: 'clamp(1.7rem, 3vw, 2.35rem)', lineHeight: 1.12, fontWeight: 800, color: '#171717' }}>
                Operations{' '}
                <span style={{ background: '#fff21a', padding: '0.05rem 0.45rem', borderRadius: 8 }}>
                  {pendingApprovals.length > 0 ? `${pendingApprovals.length} Decision Ready` : 'Running Smoothly'}
                </span>
              </h1>
              <p style={{ fontSize: '0.94rem', color: 'var(--fg-secondary)', marginTop: '0.55rem', marginBottom: '1rem', maxWidth: 520 }}>
                Follow each order step-by-step from stock check and supplier selection to final sign-off.
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem' }}>
                {pendingApprovals.length > 0 ? (
                  <button type="button" className="btn btn-lemon" onClick={() => setActiveTab('approvals')}>
                    <CheckSquare size={15} /> Review Approval <ArrowRight size={14} />
                  </button>
                ) : null}
                <button type="button" className="btn btn-dark" onClick={() => setActiveTab('orders')}>
                  <PlusCircle size={15} /> Create Order
                </button>
              </div>
            </div>

            <div style={{ display: 'grid', gap: '0.85rem' }}>
              <ThreeDVisual width={270} height={165} />
              <div className="hero-metrics-grid">
                <button type="button" className="panel-flat" style={{ textAlign: 'left', cursor: 'pointer' }} onClick={() => setActiveTab('orders')}>
                  <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--fg-muted)' }}>Active Orders</div>
                  <div className="font-display" style={{ fontSize: '1.65rem', fontWeight: 800, marginTop: 2 }}>{dashboard?.kpis?.openOrders ?? '—'}</div>
                </button>
                <button type="button" className="panel-flat" style={{ textAlign: 'left', cursor: 'pointer' }} onClick={() => setActiveTab('operations')}>
                  <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--fg-muted)' }}>Low Stock</div>
                  <div className="font-display" style={{ fontSize: '1.65rem', fontWeight: 800, marginTop: 2, color: '#d92652' }}>{dashboard?.kpis?.shortages ?? '—'}</div>
                </button>
                <button type="button" className="panel-flat" style={{ textAlign: 'left', cursor: 'pointer', background: pendingApprovals.length ? 'rgba(255,242,26,0.28)' : undefined }} onClick={() => setActiveTab('approvals')}>
                  <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--fg-muted)' }}>Needs Approval</div>
                  <div className="font-display" style={{ fontSize: '1.65rem', fontWeight: 800, marginTop: 2 }}>{dashboard?.kpis?.pendingApprovals ?? '—'}</div>
                </button>
              </div>
            </div>
          </section>
        )}

        {/* Sequential Agent Task Timeline */}
        {(activeTab === 'command' || activeTab === 'approvals' || activeTab === 'orders') && (
          <AgentTimeline
            orders={orders}
            selectedOrderId={selectedOrder?.orderId}
            onSelectOrder={setSelectedOrderId}
            agentStates={agentStates}
          />
        )}

        {/* Overview Split Bento */}
        {activeTab === 'command' && (
          <div className="split-brain">
            <DecisionPassportPanel
              key={selectedOrder?.orderId || 'overview-passport'}
              order={selectedOrder}
              approval={selectedApproval}
              vendors={vendorsData.vendors}
              materials={inventoryMaterials}
              vehicles={vehiclesData.vehicles}
              user={user}
              justReplanned={justReplannedOrderId === selectedOrder?.orderId && Boolean(selectedOrder?.passport?.previousPlan)}
              onReplanSuccess={(oid) => setJustReplannedOrderId(oid)}
              onDecisionSuccess={loadAll}
            />
            <RippleGraphPanel
              authReady={Boolean(user)}
              theme="lemon-charcoal"
              orders={orders}
              vendors={vendorsData.vendors}
              materials={inventoryMaterials}
              vehicles={vehiclesData.vehicles}
              selectedOrderId={selectedOrder?.orderId}
              onSelectOrder={setSelectedOrderId}
              refreshKey={refreshKey}
            />
          </div>
        )}

        {activeTab === 'approvals' && (
          <div style={{ display: 'grid', gap: '1.2rem' }}>
            <PageVisualBanner
              badge="HUMAN SIGN-OFF"
              title="Approvals"
              highlight={pendingApprovals.length > 0 ? `${pendingApprovals.length} Waiting` : 'All Clear'}
              subtitle="Review AI-prepared purchase decisions, check options, and approve or replan in one click."
              variant="shield"
              stats={[
                { label: 'Pending', value: pendingApprovals.length, color: '#92400e' },
                { label: 'Completed', value: approvals.filter((a) => a.status !== 'pending').length },
              ]}
            />
            <section className="panel">
              <h2 style={{ fontSize: '1.1rem', marginBottom: '0.75rem', display: 'flex', alignItems: 'center', gap: 6 }}>
                <ShieldAlert size={18} color="#a66bff" /> Pending Approvals ({pendingApprovals.length})
              </h2>
              {pendingApprovals.length === 0 ? (
                <p style={{ fontSize: '0.88rem', color: 'var(--fg-muted)' }}>
                  Everything is approved and up to date.
                </p>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', gap: '1rem' }}>
                  {pendingApprovals.map((app) => {
                    const ord = orders.find((o) => o.orderId === app.orderId) || { ...app.order, passport: app.passport };
                    return (
                      <DecisionPassportPanel
                        key={app.orderId}
                        order={ord}
                        approval={app}
                        vendors={vendorsData.vendors}
              materials={inventoryMaterials}
              vehicles={vehiclesData.vehicles}
                        user={user}
                        justReplanned={justReplannedOrderId === app.orderId && Boolean(ord?.passport?.previousPlan)}
                        onReplanSuccess={(oid) => setJustReplannedOrderId(oid)}
                        onDecisionSuccess={loadAll}
                      />
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {activeTab === 'orders' && (
          <OrdersView
            orders={orders}
            products={products}
            exporters={exporters}
            vehicles={vehiclesData.vehicles}
            user={user}
            onRefresh={loadAll}
            onInspectOrder={(id) => {
              setSelectedOrderId(id);
              setActiveTab('command');
            }}
            onReplanSuccess={(oid) => {
              setJustReplannedOrderId(oid);
              setSelectedOrderId(oid);
            }}
          />
        )}

        {activeTab === 'procurement' && (
          <ProcurementView
            vendorsData={vendorsData}
            materials={inventoryMaterials}
            user={user}
            onRefresh={loadAll}
          />
        )}

        {activeTab === 'operations' && (
          <InventoryOpsView
            inventory={inventory}
            products={products}
            orders={orders}
            vehiclesData={vehiclesData}
            tasks={tasks}
            user={user}
            onRefresh={loadAll}
          />
        )}

        {activeTab === 'finance' && (
          <FinanceView
            financeData={financeData}
            vendors={vendorsData.vendors}
            exporters={exporters}
            vehicles={vehiclesData.vehicles}
            user={user}
            onRefresh={loadAll}
          />
        )}

        {activeTab === 'audit' && (
          <AuditChaosView
            logs={logs}
            vendors={vendorsData.vendors}
            usersList={usersList}
            dashboard={dashboard}
            user={user}
            onRefresh={loadAll}
          />
        )}
      </main>
    </div>
  );
}
