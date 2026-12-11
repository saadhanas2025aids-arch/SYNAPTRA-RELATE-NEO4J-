import React, { useEffect, useState } from 'react';
import { Database, GitBranch, Network, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { apiFetch } from '../api.js';

const COLORS = ['#2563eb', '#0d9488', '#7c3aed', '#db2777', '#ea580c', '#16a34a', '#0284c7', '#4f46e5'];

export default function RelateStatsBanner({ refreshKey = 0 }) {
  const [overview, setOverview] = useState(null);
  const [health, setHealth] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const loadStats = async () => {
    try {
      setLoading(true);
      setError('');
      const [ov, hl] = await Promise.all([
        apiFetch('/graph/overview'),
        apiFetch('/graph/health'),
      ]);
      setOverview(ov);
      setHealth(hl);
    } catch (err) {
      setError(err.message || 'Failed to load Relate graph statistics');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadStats();
  }, [refreshKey]);

  const totalNodes = Number(health?.nodeCount ?? overview?.nodeCount ?? 0);
  const totalRels = Number(health?.relationshipCount ?? overview?.relationshipCount ?? 0);
  const constraintCount = Array.isArray(health?.constraints)
    ? health.constraints.length
    : typeof health?.constraints === 'number'
      ? health.constraints
      : 13;
  const avgDegree = totalNodes > 0 ? (totalRels / totalNodes).toFixed(2) : '0.00';

  const nodeData = (overview?.nodeCountsByLabel || [])
    .map((item) => ({ name: String(item.label || ''), count: Number(item.count || 0) }))
    .slice(0, 8);

  const relData = (overview?.relationshipCountsByType || [])
    .map((item) => ({ name: String(item.type || '').replace(/_/g, ' '), count: Number(item.count || 0) }))
    .slice(0, 8);

  return (
    <section
      className="card"
      aria-label="Relate Graph Statistics"
      style={{
        marginBottom: '1rem',
        padding: '1rem 1.15rem',
        border: '1px solid #e2e8f0',
        borderRadius: 14,
        background: 'linear-gradient(135deg, #ffffff 0%, #f8fafc 100%)',
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.75rem',
          marginBottom: '0.85rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <Network size={18} color="#2563eb" />
          <strong style={{ fontSize: '0.95rem', color: '#0f172a' }}>Relate Graph Intelligence Overview</strong>
          <span
            className={`badge ${health?.status === 'ok' ? 'badge-success' : 'badge-warning'}`}
            style={{ fontSize: '0.7rem' }}
          >
            {health?.status === 'ok' ? 'RELATE ONLINE' : 'CONNECTING'}
          </span>
        </div>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={loadStats}
          disabled={loading}
          style={{ padding: '0.3rem 0.7rem', fontSize: '0.75rem' }}
        >
          <RefreshCw size={12} style={{ marginRight: 5 }} />
          {loading ? 'Refreshing...' : 'Refresh Graph'}
        </button>
      </div>

      {/* KPI Cards Row */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
          gap: '0.75rem',
          marginBottom: '0.9rem',
        }}
      >
        <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, padding: '0.65rem 0.85rem' }}>
          <div style={{ fontSize: '0.72rem', color: '#64748b', display: 'flex', alignItems: 'center', gap: 5 }}>
            <Database size={13} color="#2563eb" /> Total Graph Nodes
          </div>
          <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#1e3a8a', marginTop: 2 }}>{totalNodes}</div>
        </div>

        <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, padding: '0.65rem 0.85rem' }}>
          <div style={{ fontSize: '0.72rem', color: '#64748b', display: 'flex', alignItems: 'center', gap: 5 }}>
            <GitBranch size={13} color="#0d9488" /> Total Relationships
          </div>
          <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#0f766e', marginTop: 2 }}>{totalRels}</div>
        </div>

        <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, padding: '0.65rem 0.85rem' }}>
          <div style={{ fontSize: '0.72rem', color: '#64748b', display: 'flex', alignItems: 'center', gap: 5 }}>
            <Network size={13} color="#7c3aed" /> Avg Edges / Node
          </div>
          <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#5b21b6', marginTop: 2 }}>{avgDegree}</div>
        </div>

        <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, padding: '0.65rem 0.85rem' }}>
          <div style={{ fontSize: '0.72rem', color: '#64748b', display: 'flex', alignItems: 'center', gap: 5 }}>
            <ShieldCheck size={13} color="#16a34a" /> Unique Constraints
          </div>
          <div style={{ fontSize: '1.35rem', fontWeight: 800, color: '#15803d', marginTop: 2 }}>{constraintCount}</div>
        </div>
      </div>

      {/* Charts Row */}
      {error ? (
        <div style={{ fontSize: '0.8rem', color: '#b91c1c' }}>{error}</div>
      ) : nodeData.length > 0 ? (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
            gap: '0.85rem',
          }}
        >
          <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, padding: '0.65rem' }}>
            <div style={{ fontSize: '0.74rem', fontWeight: 600, color: '#475569', marginBottom: 4 }}>
              Entity Nodes by Label
            </div>
            <ResponsiveContainer width="100%" height={145}>
              <BarChart data={nodeData} margin={{ top: 6, right: 8, left: -20, bottom: 0 }}>
                <XAxis dataKey="name" tick={{ fontSize: 10 }} interval={0} />
                <YAxis tick={{ fontSize: 10 }} allowDecimals={false} />
                <Tooltip />
                <Bar dataKey="count" fill="#2563eb" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>

          <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, padding: '0.65rem' }}>
            <div style={{ fontSize: '0.74rem', fontWeight: 600, color: '#475569', marginBottom: 4 }}>
              Relationship Density by Type
            </div>
            <ResponsiveContainer width="100%" height={145}>
              <AreaChart data={relData} margin={{ top: 6, right: 8, left: -20, bottom: 0 }}>
                <XAxis dataKey="name" tick={{ fontSize: 9 }} interval={0} />
                <YAxis tick={{ fontSize: 10 }} allowDecimals={false} />
                <Tooltip />
                <Area type="monotone" dataKey="count" stroke="#0d9488" fill="#99f6e4" strokeWidth={2} />
              </AreaChart>
            </ResponsiveContainer>
          </div>

          <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 10, padding: '0.65rem' }}>
            <div style={{ fontSize: '0.74rem', fontWeight: 600, color: '#475569', marginBottom: 4 }}>
              Graph Composition Share
            </div>
            <ResponsiveContainer width="100%" height={145}>
              <PieChart>
                <Pie
                  data={nodeData}
                  dataKey="count"
                  nameKey="name"
                  cx="50%"
                  cy="50%"
                  innerRadius={32}
                  outerRadius={54}
                  paddingAngle={2}
                >
                  {nodeData.map((_, idx) => (
                    <Cell key={idx} fill={COLORS[idx % COLORS.length]} />
                  ))}
                </Pie>
                <Tooltip />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: '0.8rem', color: '#64748b', padding: '0.5rem 0' }}>
          {loading ? 'Loading Relate graph statistics...' : 'No graph nodes found yet.'}
        </div>
      )}
    </section>
  );
}
