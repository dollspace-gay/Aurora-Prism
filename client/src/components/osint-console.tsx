import { useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Eye,
  FileSearch,
  Fingerprint,
  GitBranch,
  Globe,
  Radio,
  Search,
  ShieldCheck,
  Trash2,
} from 'lucide-react';

interface OsintOverview {
  retentionEnabled: boolean;
  counts: {
    commitProofs: number;
    verifiedSignatures: number;
    tombstones: number;
    identityEvents: number;
    timingSignals: number;
    mediaForensics: number;
    artifacts: number;
    watchlists: number;
  };
  watchlists: Array<{
    id: number;
    slug: string;
    name: string;
    description?: string | null;
    feedUri?: string | null;
    matchCount: number;
    rules: Record<string, unknown>;
  }>;
  recentMatches: Array<{
    id: number;
    watchlistId: number;
    uri: string;
    repoDid: string;
    collection: string;
    matchedReasons: string[];
    recordPreview?: string | null;
    matchedAt: string;
  }>;
  recentTombstones: Array<{
    id: number;
    uri: string;
    repoDid: string;
    collection: string;
    deletedInRev?: string | null;
    deleteCommitCid?: string | null;
    recordSnapshot?: Record<string, unknown> | null;
    deletedAt: string;
  }>;
}

export function OsintConsole() {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<
    'overview' | 'dossier' | 'provenance' | 'forensics' | 'threats'
  >('overview');

  // Threat Heuristics & Bluesky T&S Evidence ZIP state
  const [caseTitle, setCaseTitle] = useState('');
  const [casePhenomenon, setCasePhenomenon] = useState(
    'comprehensive_incident'
  );
  const [caseTargetUri, setCaseTargetUri] = useState('');
  const [caseTargetDid, setCaseTargetDid] = useState('');
  const [caseSuspectDids, setCaseSuspectDids] = useState('');
  const [caseNotes, setCaseNotes] = useState('');
  const [exportBusy, setExportBusy] = useState(false);

  const [liveAlerts, setLiveAlerts] = useState<
    Array<{
      slug: string;
      watchlistName: string;
      uri: string;
      repoDid: string;
      matchedReasons: string[];
      recordPreview?: string;
      matchedAt: string;
    }>
  >([]);

  // Watchlist form state
  const [wlSlug, setWlSlug] = useState('');
  const [wlName, setWlName] = useState('');
  const [wlKeywords, setWlKeywords] = useState('');
  const [wlDomains, setWlDomains] = useState('');

  // Actor dossier & pivot state
  const [actorQuery, setActorQuery] = useState('');
  const [dossierData, setDossierData] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [pivotField, setPivotField] = useState<'pdsHost' | 'key' | 'handle'>(
    'pdsHost'
  );
  const [pivotVal, setPivotVal] = useState('');
  const [pivotResult, setPivotResult] = useState<{
    dids: string[];
    events: Array<Record<string, unknown>>;
  } | null>(null);

  // Provenance & proof verification state
  const [provUri, setProvUri] = useState('');
  const [provData, setProvData] = useState<Record<string, unknown> | null>(
    null
  );
  const [proofVerifyResult, setProofVerifyResult] = useState<Record<
    string,
    unknown
  > | null>(null);

  // Artifact, Narrative & Media search state
  const [artifactQuery, setArtifactQuery] = useState('');
  const [artifactResults, setArtifactResults] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [narrativeQuery, setNarrativeQuery] = useState('');
  const [narrativeResults, setNarrativeResults] = useState<
    Array<Record<string, unknown>>
  >([]);
  const [dhashQuery, setDhashQuery] = useState('');
  const [mediaResults, setMediaResults] = useState<Record<
    string,
    unknown
  > | null>(null);

  const { data: overview } = useQuery<OsintOverview>({
    queryKey: ['/api/osint/overview'],
    queryFn: () => api.get('/api/osint/overview'),
    refetchInterval: 10_000,
  });

  const { data: cibData } = useQuery<{
    coAmplificationBursts: Array<{
      targetUri: string;
      actorCount: number;
      eventCount: number;
      spanMs: number;
      sharedClockIds: number[];
      actors: string[];
    }>;
    temporalAnomalies: Array<{
      uri: string;
      repoDid: string;
      clockSkewMs: number | null;
      createdDriftMs: number | null;
    }>;
  }>({
    queryKey: ['/api/osint/cib'],
    queryFn: () => api.get('/api/osint/cib'),
    enabled: activeTab === 'forensics',
  });

  const { data: dogpileData } = useQuery<{
    incidents: Array<{
      targetUri: string;
      targetDid: string;
      targetPostDeleted: boolean;
      targetTextPreview: string;
      threatScore: number;
      classification: string;
      triggeredHeuristics: string[];
      metrics: {
        pileOnScore: number;
        quoteToLikeRatio: number;
        replyCount: number;
        quoteCount: number;
        likeCount: number;
        distinctResponders: number;
      };
      socialDistance: {
        strangerRatio: number;
        strangerCount: number;
      };
      instigatorHubs: Array<{
        hubDid: string;
        raiderFollowerCount: number;
        quoteUri: string | null;
      }>;
      hitAndRunTombstones: Array<{
        uri: string;
        repoDid: string;
        textPreview: string;
      }>;
    }>;
  }>({
    queryKey: ['/api/osint/threats/dogpiles'],
    queryFn: () => api.get('/api/osint/threats/dogpiles?minInteractions=2'),
    enabled: activeTab === 'threats',
  });

  const { data: coordGraphData } = useQuery<{
    coornetAdaptiveWindowMs: number;
    appliedWindowMs: number;
    totalBipartiteActions: number;
    clusters: Array<{
      clusterId: string;
      memberCount: number;
      edgeCount: number;
      totalCoActions: number;
      meanSimilarity: number;
      sharedInfrastructure: {
        sharedPdsHosts: string[];
        sharedKeys: string[];
        sharedTidClockIds: number[];
      };
      members: Array<{
        did: string;
        role: string;
        eigenvectorCentrality: number;
        weightedDegree: number;
      }>;
    }>;
  }>({
    queryKey: ['/api/osint/threats/coordination'],
    queryFn: () => api.get('/api/osint/threats/coordination?minCoActions=2'),
    enabled: activeTab === 'threats',
  });

  const { data: harassmentData } = useQuery<{
    blockEvasionIncidents: Array<{
      victimDid: string;
      blockedDid: string;
      suspectedAltDid: string;
      interactionUri: string;
      delayAfterBlockSeconds: number;
      confidenceScore: number;
      correlationSignals: string[];
    }>;
    weaponizedListIncidents: Array<{
      targetDid: string;
      listCount: number;
      distinctCreators: number;
      deletedItemCount: number;
      severityScore: number;
      flaggedLists: Array<{
        listUri: string;
        creatorDid: string;
        listName: string;
        deletedItem: boolean;
        matchedTerms: string[];
      }>;
    }>;
  }>({
    queryKey: ['/api/osint/threats/harassment'],
    queryFn: () => api.get('/api/osint/threats/harassment'),
    enabled: activeTab === 'threats',
  });

  const downloadEvidenceZip = async (overrideParams?: {
    caseTitle?: string;
    phenomenon?: string;
    targetUri?: string;
    targetDid?: string;
    suspectDids?: string[];
    notes?: string;
  }) => {
    setExportBusy(true);
    try {
      const body = {
        caseTitle: overrideParams?.caseTitle ?? (caseTitle.trim() || undefined),
        phenomenon: overrideParams?.phenomenon ?? casePhenomenon,
        targetUri:
          overrideParams?.targetUri ?? (caseTargetUri.trim() || undefined),
        targetDid:
          overrideParams?.targetDid ?? (caseTargetDid.trim() || undefined),
        suspectDids:
          overrideParams?.suspectDids ??
          (caseSuspectDids
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean) ||
            undefined),
        notes: overrideParams?.notes ?? (caseNotes.trim() || undefined),
      };
      const resp = await fetch('/api/osint/evidence/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!resp.ok) {
        throw new Error(`Export failed (${resp.status})`);
      }
      const blob = await resp.blob();
      const cd = resp.headers.get('Content-Disposition') || '';
      const fnameMatch = /filename="([^"]+)"/.exec(cd);
      const filename = fnameMatch?.[1] || 'aurora-ts-evidence.zip';
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } finally {
      setExportBusy(false);
    }
  };

  useEffect(() => {
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/osint/alerts/stream');
      es.addEventListener('match', (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data);
          setLiveAlerts((prev) => [parsed, ...prev].slice(0, 25));
          queryClient.invalidateQueries({ queryKey: ['/api/osint/overview'] });
        } catch {
          // ignore malformed SSE frame
        }
      });
    } catch {
      // ignore SSE connection failure
    }
    return () => {
      es?.close();
    };
  }, [queryClient]);

  const createWatchlist = useMutation({
    mutationFn: () =>
      api.post('/api/osint/watchlists', {
        slug: wlSlug,
        name: wlName,
        rules: {
          keywords: wlKeywords
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          domains: wlDomains
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        },
        retroactiveScan: true,
      }),
    onSuccess: () => {
      setWlSlug('');
      setWlName('');
      setWlKeywords('');
      setWlDomains('');
      queryClient.invalidateQueries({ queryKey: ['/api/osint/overview'] });
    },
  });

  const deleteWatchlist = useMutation({
    mutationFn: (slug: string) => api.delete(`/api/osint/watchlists/${slug}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/osint/overview'] });
    },
  });

  const lookupActor = async () => {
    if (!actorQuery.trim()) return;
    const res = await api.get<Record<string, unknown>>(
      `/api/osint/actor?actor=${encodeURIComponent(actorQuery.trim())}`
    );
    setDossierData(res);
  };

  const syncPlc = async (did: string) => {
    await api.post('/api/osint/plc-sync', { did });
    const res = await api.get<Record<string, unknown>>(
      `/api/osint/actor?actor=${encodeURIComponent(did)}`
    );
    setDossierData(res);
  };

  const runPivot = async () => {
    if (!pivotVal.trim()) return;
    const res = await api.get<{
      dids: string[];
      events: Array<Record<string, unknown>>;
    }>(`/api/osint/pivot?${pivotField}=${encodeURIComponent(pivotVal.trim())}`);
    setPivotResult(res);
  };

  const lookupProvenance = async (uriArg?: string) => {
    const target = (uriArg ?? provUri).trim();
    if (!target) return;
    setProvUri(target);
    setProofVerifyResult(null);
    const res = await api.get<Record<string, unknown>>(
      `/api/osint/provenance?uri=${encodeURIComponent(target)}`
    );
    setProvData(res);
  };

  const verifyCommitProof = async (commitCid: string, repoDid?: string) => {
    const res = await api.post<Record<string, unknown>>(
      '/api/osint/verify-proof',
      { commitCid, repoDid }
    );
    setProofVerifyResult(res);
  };

  const runArtifactSearch = async () => {
    const res = await api.get<Record<string, unknown>>(
      `/api/osint/artifacts?value=${encodeURIComponent(artifactQuery.trim())}`
    );
    setArtifactResults(res);
  };

  const runNarrativeSearch = async () => {
    if (!narrativeQuery.trim()) return;
    const res = await api.get<{ matches: Array<Record<string, unknown>> }>(
      `/api/osint/narratives?text=${encodeURIComponent(narrativeQuery.trim())}`
    );
    setNarrativeResults(res.matches || []);
  };

  const runMediaSearch = async () => {
    if (!dhashQuery.trim()) return;
    const param =
      dhashQuery.trim().length === 16
        ? `dhash=${encodeURIComponent(dhashQuery.trim())}`
        : `cid=${encodeURIComponent(dhashQuery.trim())}`;
    const res = await api.get<Record<string, unknown>>(
      `/api/osint/media/similar?${param}`
    );
    setMediaResults(res);
  };

  const counts = overview?.counts;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Card>
          <CardContent className="p-4">
            <div className="text-xs text-muted-foreground uppercase font-mono">
              Signed Commit Proofs
            </div>
            <div className="text-2xl font-bold mt-1">
              {counts?.commitProofs ?? 0}
            </div>
            <div className="text-xs text-emerald-500 mt-1">
              {counts?.verifiedSignatures ?? 0} ECDSA verified
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="text-xs text-muted-foreground uppercase font-mono">
              Archived Tombstones
            </div>
            <div className="text-2xl font-bold mt-1">
              {counts?.tombstones ?? 0}
            </div>
            <div className="text-xs text-muted-foreground mt-1">
              Soft-deleted snapshots
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="text-xs text-muted-foreground uppercase font-mono">
              Identity &amp; PLC Events
            </div>
            <div className="text-2xl font-bold mt-1">
              {counts?.identityEvents ?? 0}
            </div>
            <div className="text-xs text-muted-foreground mt-1">
              Handle / key / PDS lineage
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="text-xs text-muted-foreground uppercase font-mono">
              Selectors &amp; Media pHashes
            </div>
            <div className="text-2xl font-bold mt-1">
              {(counts?.artifacts ?? 0) + (counts?.mediaForensics ?? 0)}
            </div>
            <div className="text-xs text-muted-foreground mt-1">
              {counts?.artifacts ?? 0} selectors · {counts?.mediaForensics ?? 0}{' '}
              blobs
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="flex flex-wrap gap-2 border-b border-border pb-3">
        <Button
          variant={activeTab === 'overview' ? 'default' : 'outline'}
          size="sm"
          onClick={() => setActiveTab('overview')}
        >
          <Radio className="h-4 w-4 mr-2" />
          Watchlists &amp; Live Alerts
        </Button>
        <Button
          variant={activeTab === 'dossier' ? 'default' : 'outline'}
          size="sm"
          onClick={() => setActiveTab('dossier')}
        >
          <GitBranch className="h-4 w-4 mr-2" />
          Actor Dossier &amp; Infra Pivot
        </Button>
        <Button
          variant={activeTab === 'provenance' ? 'default' : 'outline'}
          size="sm"
          onClick={() => setActiveTab('provenance')}
        >
          <ShieldCheck className="h-4 w-4 mr-2" />
          Tombstones &amp; Chain-of-Custody
        </Button>
        <Button
          variant={activeTab === 'forensics' ? 'default' : 'outline'}
          size="sm"
          onClick={() => setActiveTab('forensics')}
        >
          <Fingerprint className="h-4 w-4 mr-2" />
          CIB Bursts, Artifacts &amp; Media pHash
        </Button>
        <Button
          variant={activeTab === 'threats' ? 'default' : 'outline'}
          size="sm"
          onClick={() => setActiveTab('threats')}
        >
          <AlertTriangle className="h-4 w-4 mr-2" />
          Threat Heuristics &amp; T&amp;S ZIP
        </Button>
      </div>

      {activeTab === 'overview' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Eye className="h-5 w-5 text-primary" />
                OSINT Watchlist Feed Generators
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-2 gap-2">
                <input
                  className="px-3 py-2 rounded border border-border bg-background text-sm"
                  placeholder="Slug (e.g. disinfo-domains)"
                  value={wlSlug}
                  onChange={(e) => setWlSlug(e.target.value)}
                />
                <input
                  className="px-3 py-2 rounded border border-border bg-background text-sm"
                  placeholder="Watchlist Display Name"
                  value={wlName}
                  onChange={(e) => setWlName(e.target.value)}
                />
              </div>
              <input
                className="w-full px-3 py-2 rounded border border-border bg-background text-sm"
                placeholder="Keywords (comma-separated)"
                value={wlKeywords}
                onChange={(e) => setWlKeywords(e.target.value)}
              />
              <input
                className="w-full px-3 py-2 rounded border border-border bg-background text-sm"
                placeholder="Watched Domains (comma-separated, e.g. t.me, suspect.example)"
                value={wlDomains}
                onChange={(e) => setWlDomains(e.target.value)}
              />
              <Button
                size="sm"
                disabled={!wlSlug.trim() || !wlName.trim()}
                onClick={() => createWatchlist.mutate()}
              >
                Create Watchlist &amp; ATProto FeedGenerator
              </Button>

              <div className="space-y-2 pt-3 border-t border-border">
                {(overview?.watchlists || []).map((wl) => (
                  <div
                    key={wl.id}
                    className="p-3 rounded border border-border bg-muted/20 flex items-start justify-between gap-2"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="font-medium text-sm">
                        {wl.name}{' '}
                        <span className="text-xs font-mono text-primary">
                          ({wl.matchCount} hits)
                        </span>
                      </div>
                      {wl.feedUri && (
                        <div className="text-xs font-mono text-muted-foreground break-all">
                          {wl.feedUri}
                        </div>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => deleteWatchlist.mutate(wl.slug)}
                    >
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Radio className="h-5 w-5 text-emerald-500" />
                Live Watchlist Detections
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 max-h-[460px] overflow-y-auto">
              {[...liveAlerts, ...(overview?.recentMatches || [])]
                .slice(0, 20)
                .map((m, idx) => (
                  <div
                    key={`${m.uri}-${idx}`}
                    className="p-3 rounded border border-border bg-background space-y-1"
                  >
                    <div className="flex items-center justify-between text-xs font-mono">
                      <span className="text-primary">
                        {m.matchedReasons?.join(', ')}
                      </span>
                      <span className="text-muted-foreground">
                        {new Date(m.matchedAt).toLocaleTimeString()}
                      </span>
                    </div>
                    <div className="text-xs font-mono text-muted-foreground break-all">
                      {m.uri}
                    </div>
                    {m.recordPreview && (
                      <div className="text-sm text-foreground">
                        {m.recordPreview}
                      </div>
                    )}
                  </div>
                ))}
              {liveAlerts.length === 0 &&
                (overview?.recentMatches || []).length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    No watchlist hits recorded yet. Create a watchlist rule to
                    monitor live firehose commits and existing indexed records.
                  </p>
                )}
            </CardContent>
          </Card>
        </div>
      )}

      {activeTab === 'dossier' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Search className="h-5 w-5 text-primary" />
                Actor Intelligence Dossier
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex gap-2">
                <input
                  className="flex-1 px-3 py-2 rounded border border-border bg-background text-sm font-mono"
                  placeholder="did:plc:... or handle.bsky.social"
                  value={actorQuery}
                  onChange={(e) => setActorQuery(e.target.value)}
                />
                <Button size="sm" onClick={lookupActor}>
                  Inspect
                </Button>
              </div>
              {dossierData && (
                <div className="space-y-3 text-xs font-mono">
                  <div className="flex items-center justify-between">
                    <span className="font-bold">
                      {String(dossierData.did || '')}
                    </span>
                    {String(dossierData.did || '').startsWith('did:plc:') && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => syncPlc(String(dossierData.did))}
                      >
                        Sync PLC Audit Log
                      </Button>
                    )}
                  </div>
                  <pre className="p-3 rounded bg-muted/40 overflow-x-auto max-h-[360px]">
                    {JSON.stringify(dossierData, null, 2)}
                  </pre>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Globe className="h-5 w-5 text-primary" />
                Infrastructure &amp; Key Pivot
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex gap-2">
                <select
                  className="px-2 py-2 rounded border border-border bg-background text-sm"
                  value={pivotField}
                  onChange={(e) =>
                    setPivotField(
                      e.target.value as 'pdsHost' | 'key' | 'handle'
                    )
                  }
                >
                  <option value="pdsHost">PDS Host</option>
                  <option value="key">Rotation / Signing Key</option>
                  <option value="handle">Historical Handle</option>
                </select>
                <input
                  className="flex-1 px-3 py-2 rounded border border-border bg-background text-sm font-mono"
                  placeholder="pds.example.com or did:key:z..."
                  value={pivotVal}
                  onChange={(e) => setPivotVal(e.target.value)}
                />
                <Button size="sm" onClick={runPivot}>
                  Pivot
                </Button>
              </div>
              {pivotResult && (
                <div className="space-y-2 text-xs font-mono">
                  <div className="text-primary font-semibold">
                    Matched DIDs ({pivotResult.dids.length}):
                  </div>
                  {pivotResult.dids.map((d) => (
                    <div
                      key={d}
                      className="p-2 rounded bg-muted/30 cursor-pointer hover:bg-muted"
                      onClick={() => {
                        setActorQuery(d);
                      }}
                    >
                      {d}
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {activeTab === 'provenance' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <FileSearch className="h-5 w-5 text-primary" />
                Recent Deleted Record Tombstones
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 max-h-[500px] overflow-y-auto">
              {(overview?.recentTombstones || []).map((t) => (
                <div
                  key={t.id}
                  className="p-3 rounded border border-border bg-muted/20 space-y-1 cursor-pointer hover:border-primary/50"
                  onClick={() => lookupProvenance(t.uri)}
                >
                  <div className="flex justify-between text-xs font-mono">
                    <span className="text-amber-500">{t.collection}</span>
                    <span className="text-muted-foreground">
                      rev: {t.deletedInRev || 'n/a'}
                    </span>
                  </div>
                  <div className="text-xs font-mono break-all">{t.uri}</div>
                  {t.recordSnapshot && (
                    <pre className="text-xs bg-background p-2 rounded overflow-x-auto">
                      {JSON.stringify(t.recordSnapshot, null, 2)}
                    </pre>
                  )}
                </div>
              ))}
              {(overview?.recentTombstones || []).length === 0 && (
                <p className="text-sm text-muted-foreground">
                  No deleted records captured yet.
                </p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <CheckCircle2 className="h-5 w-5 text-emerald-500" />
                Cryptographic Chain-of-Custody Verifier
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex gap-2">
                <input
                  className="flex-1 px-3 py-2 rounded border border-border bg-background text-sm font-mono"
                  placeholder="at://did:.../app.bsky.feed.post/..."
                  value={provUri}
                  onChange={(e) => setProvUri(e.target.value)}
                />
                <Button size="sm" onClick={() => lookupProvenance()}>
                  Trace
                </Button>
              </div>

              {provData && (
                <div className="space-y-3 text-xs font-mono">
                  {Array.isArray(provData.commitProofs) &&
                    (
                      provData.commitProofs as Array<{
                        commitCid: string;
                        rev: string;
                        hasArchivedCarSlice?: boolean;
                      }>
                    ).map((cp) => (
                      <div
                        key={cp.commitCid}
                        className="p-2 rounded border border-border flex items-center justify-between gap-2"
                      >
                        <span className="truncate">
                          rev {cp.rev} · {cp.commitCid}
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            verifyCommitProof(
                              cp.commitCid,
                              String(provData.repoDid || '')
                            )
                          }
                        >
                          Verify ECDSA + MST
                        </Button>
                      </div>
                    ))}
                  {proofVerifyResult && (
                    <pre className="p-3 rounded bg-emerald-500/10 border border-emerald-500/30 overflow-x-auto">
                      {JSON.stringify(proofVerifyResult, null, 2)}
                    </pre>
                  )}
                  <pre className="p-3 rounded bg-muted/40 overflow-x-auto max-h-[300px]">
                    {JSON.stringify(provData, null, 2)}
                  </pre>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {activeTab === 'forensics' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                Co-Amplification Bursts &amp; TID Skew Anomalies
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 max-h-[460px] overflow-y-auto text-xs font-mono">
              {(cibData?.coAmplificationBursts || []).map((b) => (
                <div
                  key={b.targetUri}
                  className="p-3 rounded border border-amber-500/30 bg-amber-500/5 space-y-1"
                >
                  <div className="font-bold text-amber-500">
                    {b.actorCount} actors in {b.spanMs}ms ({b.eventCount}{' '}
                    events)
                  </div>
                  <div className="break-all">Target: {b.targetUri}</div>
                  <div>Actors: {b.actors.join(', ')}</div>
                </div>
              ))}
              {(cibData?.temporalAnomalies || []).map((a) => (
                <div
                  key={a.uri}
                  className="p-2 rounded border border-border bg-muted/20"
                >
                  <div className="break-all">{a.uri}</div>
                  <div className="text-muted-foreground">
                    skew={a.clockSkewMs ?? 0}ms · drift={a.createdDriftMs ?? 0}
                    ms
                  </div>
                </div>
              ))}
              {(cibData?.coAmplificationBursts || []).length === 0 &&
                (cibData?.temporalAnomalies || []).length === 0 && (
                  <p className="text-sm font-sans text-muted-foreground">
                    No coordinated bursts or timestamp drift anomalies detected
                    in the current window.
                  </p>
                )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                Selector Pivot, Narrative Similarity &amp; Media pHash
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex gap-2">
                <input
                  className="flex-1 px-3 py-2 rounded border border-border bg-background text-sm font-mono"
                  placeholder="Domain, UTM tag, t.me/..., 0x... selector"
                  value={artifactQuery}
                  onChange={(e) => setArtifactQuery(e.target.value)}
                />
                <Button size="sm" onClick={runArtifactSearch}>
                  Selectors
                </Button>
              </div>
              {artifactResults && (
                <pre className="p-2 rounded bg-muted/40 text-xs font-mono overflow-x-auto max-h-[140px]">
                  {JSON.stringify(artifactResults, null, 2)}
                </pre>
              )}

              <div className="flex gap-2">
                <input
                  className="flex-1 px-3 py-2 rounded border border-border bg-background text-sm"
                  placeholder="Cross-script narrative similarity text..."
                  value={narrativeQuery}
                  onChange={(e) => setNarrativeQuery(e.target.value)}
                />
                <Button size="sm" onClick={runNarrativeSearch}>
                  Narratives
                </Button>
              </div>
              {narrativeResults.length > 0 && (
                <pre className="p-2 rounded bg-muted/40 text-xs font-mono overflow-x-auto max-h-[140px]">
                  {JSON.stringify(narrativeResults, null, 2)}
                </pre>
              )}

              <div className="flex gap-2">
                <input
                  className="flex-1 px-3 py-2 rounded border border-border bg-background text-sm font-mono"
                  placeholder="16-char dHash hex or blob CID"
                  value={dhashQuery}
                  onChange={(e) => setDhashQuery(e.target.value)}
                />
                <Button size="sm" onClick={runMediaSearch}>
                  pHash Match
                </Button>
              </div>
              {mediaResults && (
                <pre className="p-2 rounded bg-muted/40 text-xs font-mono overflow-x-auto max-h-[140px]">
                  {JSON.stringify(mediaResults, null, 2)}
                </pre>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {activeTab === 'threats' && (
        <div className="space-y-6">
          <Card className="border-primary/40">
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Archive className="h-5 w-5 text-primary" />
                Bluesky Trust &amp; Safety Forensic Evidence Bundle (.zip)
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-muted-foreground">
                Packages signed Repo v3 <code>.car</code> commit blocks (proving
                deleted posts &amp; edits via ECDSA + MST inclusion/deletion
                proofs), DID/PLC audit lineage, dogpile/CooRnet/block-evasion
                analytics, SHA-256 manifest, AppView ECDSA signature, and
                offline <code>verify_evidence.mjs</code> verifier.
              </p>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                <input
                  className="px-3 py-2 rounded border border-border bg-background text-sm"
                  placeholder="Case Title (e.g. Coordinated Raid on @victim)"
                  value={caseTitle}
                  onChange={(e) => setCaseTitle(e.target.value)}
                />
                <select
                  className="px-3 py-2 rounded border border-border bg-background text-sm"
                  value={casePhenomenon}
                  onChange={(e) => setCasePhenomenon(e.target.value)}
                >
                  <option value="comprehensive_incident">
                    Comprehensive Incident Bundle
                  </option>
                  <option value="cyber_mobbing_dogpile">
                    Cyber Mobbing / Quote-Post Raid
                  </option>
                  <option value="coordinated_inauthentic_behavior">
                    Coordinated Inauthentic Behavior (CIB)
                  </option>
                  <option value="block_evasion_harassment">
                    Block-Evasion Sockpuppet Harassment
                  </option>
                  <option value="weaponized_lists">
                    Weaponized Public Lists / Starter Packs
                  </option>
                  <option value="deleted_content_provenance">
                    Deleted Post &amp; Edit Provenance
                  </option>
                </select>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                <input
                  className="px-3 py-2 rounded border border-border bg-background text-sm font-mono"
                  placeholder="Target Post URI (optional, at://did:.../app.bsky.feed.post/...)"
                  value={caseTargetUri}
                  onChange={(e) => setCaseTargetUri(e.target.value)}
                />
                <input
                  className="px-3 py-2 rounded border border-border bg-background text-sm font-mono"
                  placeholder="Target / Victim DID or Handle (optional)"
                  value={caseTargetDid}
                  onChange={(e) => setCaseTargetDid(e.target.value)}
                />
              </div>
              <input
                className="w-full px-3 py-2 rounded border border-border bg-background text-sm font-mono"
                placeholder="Suspect DIDs (optional, comma-separated)"
                value={caseSuspectDids}
                onChange={(e) => setCaseSuspectDids(e.target.value)}
              />
              <input
                className="w-full px-3 py-2 rounded border border-border bg-background text-sm"
                placeholder="Investigator Notes for REPORT.md (optional)"
                value={caseNotes}
                onChange={(e) => setCaseNotes(e.target.value)}
              />
              <Button
                size="sm"
                disabled={exportBusy}
                onClick={() => void downloadEvidenceZip()}
              >
                <Archive className="h-4 w-4 mr-2" />
                {exportBusy
                  ? 'Packaging Signed .zip...'
                  : 'Export Bluesky T&S Evidence .zip'}
              </Button>
            </CardContent>
          </Card>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  Dogpile, Mobbing &amp; Quote-Post Raids
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 max-h-[460px] overflow-y-auto text-xs font-mono">
                {(dogpileData?.incidents || []).map((inc) => (
                  <div
                    key={inc.targetUri}
                    className="p-3 rounded border border-destructive/40 bg-destructive/5 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-destructive uppercase">
                        {inc.classification} ({inc.threatScore}/100)
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void downloadEvidenceZip({
                            phenomenon: 'cyber_mobbing_dogpile',
                            targetUri: inc.targetUri,
                            targetDid: inc.targetDid,
                          })
                        }
                      >
                        Export .zip
                      </Button>
                    </div>
                    <div className="break-all text-muted-foreground">
                      {inc.targetUri}{' '}
                      {inc.targetPostDeleted ? '(DELETED TARGET)' : ''}
                    </div>
                    <div>
                      PileOn={inc.metrics.pileOnScore} · Q/L=
                      {inc.metrics.quoteToLikeRatio} · &gt;=3-Hop Strangers=
                      {Math.round(inc.socialDistance.strangerRatio * 100)}%
                    </div>
                    {inc.instigatorHubs.length > 0 && (
                      <div className="text-amber-500">
                        Instigator Hub: {inc.instigatorHubs[0].hubDid} (
                        {inc.instigatorHubs[0].raiderFollowerCount} raiders)
                      </div>
                    )}
                    {inc.hitAndRunTombstones.length > 0 && (
                      <div className="text-amber-500">
                        Hit-and-Run Deleted Replies/Quotes:{' '}
                        {inc.hitAndRunTombstones.length}
                      </div>
                    )}
                  </div>
                ))}
                {(dogpileData?.incidents || []).length === 0 && (
                  <p className="text-sm font-sans text-muted-foreground">
                    No dogpile or raid threads detected yet.
                  </p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  CooRnet &amp; TF-IDF Co-Action Clusters
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 max-h-[460px] overflow-y-auto text-xs font-mono">
                {coordGraphData && (
                  <div className="text-muted-foreground">
                    CooRnet Adaptive Δt:{' '}
                    {coordGraphData.coornetAdaptiveWindowMs}
                    ms · Actions: {coordGraphData.totalBipartiteActions}
                  </div>
                )}
                {(coordGraphData?.clusters || []).map((cl) => (
                  <div
                    key={cl.clusterId}
                    className="p-3 rounded border border-amber-500/40 bg-amber-500/5 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-amber-500">
                        {cl.clusterId}: {cl.memberCount} actors (
                        {cl.totalCoActions} co-actions)
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void downloadEvidenceZip({
                            phenomenon: 'coordinated_inauthentic_behavior',
                            suspectDids: cl.members.map((m) => m.did),
                          })
                        }
                      >
                        Export .zip
                      </Button>
                    </div>
                    <div>Mean Cosine Sim: {cl.meanSimilarity}</div>
                    <div className="space-y-1">
                      {cl.members.slice(0, 5).map((m) => (
                        <div key={m.did} className="truncate">
                          [{m.role}] {m.did} (ec={m.eigenvectorCentrality})
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
                {(coordGraphData?.clusters || []).length === 0 && (
                  <p className="text-sm font-sans text-muted-foreground">
                    No multi-incident coordinated clusters above threshold.
                  </p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">
                  Block-Evasion &amp; Weaponized Lists
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 max-h-[460px] overflow-y-auto text-xs font-mono">
                {(harassmentData?.blockEvasionIncidents || []).map(
                  (be, idx) => (
                    <div
                      key={`${be.interactionUri}-${idx}`}
                      className="p-3 rounded border border-destructive/40 bg-destructive/5 space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-destructive">
                          Block Evasion ({be.confidenceScore}/100)
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            void downloadEvidenceZip({
                              phenomenon: 'block_evasion_harassment',
                              targetDid: be.victimDid,
                              suspectDids: [be.blockedDid, be.suspectedAltDid],
                            })
                          }
                        >
                          Export .zip
                        </Button>
                      </div>
                      <div className="truncate">Victim: {be.victimDid}</div>
                      <div className="truncate">
                        Blocked: {be.blockedDid} → Alt: {be.suspectedAltDid} (+
                        {be.delayAfterBlockSeconds}s)
                      </div>
                      <div className="text-amber-500 break-all">
                        {be.correlationSignals.join(', ')}
                      </div>
                    </div>
                  )
                )}
                {(harassmentData?.weaponizedListIncidents || []).map((wl) => (
                  <div
                    key={wl.targetDid}
                    className="p-3 rounded border border-amber-500/40 bg-amber-500/5 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-amber-500">
                        Weaponized Lists ({wl.severityScore}/100)
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void downloadEvidenceZip({
                            phenomenon: 'weaponized_lists',
                            targetDid: wl.targetDid,
                          })
                        }
                      >
                        Export .zip
                      </Button>
                    </div>
                    <div className="truncate">Target: {wl.targetDid}</div>
                    <div>
                      {wl.listCount} lists ({wl.deletedItemCount} hit-and-run
                      deleted items)
                    </div>
                  </div>
                ))}
                {(harassmentData?.blockEvasionIncidents || []).length === 0 &&
                  (harassmentData?.weaponizedListIncidents || []).length ===
                    0 && (
                    <p className="text-sm font-sans text-muted-foreground">
                      No block-evasion or weaponized list targeting detected.
                    </p>
                  )}
              </CardContent>
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}
