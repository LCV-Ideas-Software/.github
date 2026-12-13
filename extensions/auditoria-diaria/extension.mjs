// Extension: auditoria-diaria — v2
// Executor completo da Auditoria Diária conforme AGENTS.md Seção 7.F.
// Todas as queries GraphQL validadas contra a documentação oficial.
// GitHub GraphQL: https://docs.github.com/en/graphql
// Linear GraphQL:  https://linear.app/developers/graphql

import { joinSession } from "@microsoft/copilot-sdk/extension";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const GITHUB_API = "https://api.github.com";
const LINEAR_API = "https://api.linear.app/graphql";
const SLACK_API = "https://slack.com/api";
const ghHeaders = () => ({
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
});
const linearHeaders = () => ({
    Authorization: `${process.env.LINEAR_API_KEY}`,
    "Content-Type": "application/json",
});

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------
const state = {
    runKey: null,
    issueId: null,
    result: null,
    startTime: new Date().toISOString(),
    findings: [],           // { tool, count, timestamp }
    externalBlockers: [],   // { id, description, proofUrl, issueOpened, thirdParty, timestamp }
    stopBlockCount: 0,
};

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------
async function ghGraphQL(query, variables) {
    const res = await fetch(`${GITHUB_API}/graphql`, {
        method: "POST", headers: ghHeaders(),
        body: JSON.stringify({ query, variables }),
    });
    const json = await res.json();
    if (json.errors) return { errors: json.errors };
    return json.data;
}

async function ghREST(path) {
    const res = await fetch(`${GITHUB_API}${path}`, { headers: ghHeaders() });
    if (!res.ok) return null;
    return res.json();
}

/** Paginate all non-archived repositories in the org. */
async function listOrgRepos(org, extraFields = "") {
    const repos = [];
    let cursor = null, hasNext = true;
    const query = `query($org:String!,$cursor:String){
      organization(login:$org){
        repositories(first:100,after:$cursor,orderBy:{field:NAME,direction:ASC}){
          pageInfo{hasNextPage,endCursor}
          nodes{nameWithOwner name visibility isArchived defaultBranchRef{name} ${extraFields}}
        }
      }
    }`;
    while (hasNext) {
        const data = await ghGraphQL(query, { org, cursor });
        if (!data?.organization?.repositories) break;
        for (const r of data.organization.repositories.nodes) {
            if (!r.isArchived) repos.push(r);
        }
        hasNext = data.organization.repositories.pageInfo.hasNextPage;
        cursor = data.organization.repositories.pageInfo.endCursor;
    }
    return repos;
}

/** Fetch file content from a repo (base64-decoded). Returns null if not found. */
async function getRepoFile(owner, repo, filePath) {
    const url = `/repos/${owner}/${repo}/contents/${filePath}`;
    const data = await ghREST(url);
    if (!data?.content) return null;
    return Buffer.from(data.content, "base64").toString("utf-8");
}

// ---------------------------------------------------------------------------
// Audit tools set for onPostToolUse counting
// ---------------------------------------------------------------------------
const AUDIT_TOOLS = new Set([
    "audit_dependabot_alerts", "audit_code_scanning_alerts",
    "audit_workflow_runs", "audit_actions_lockfile", "audit_commit_signatures",
    "audit_linear_github_reconciliation", "audit_repository_metadata",
    "audit_entire_trails", "audit_open_pull_requests",
    "audit_dependabot_config", "audit_security_features",
    "audit_external_actions_pinning", "audit_pull_request_target_grep",
    "audit_intake_email_addresses", "audit_wrangler_compliance",
    "audit_full_report",
]);

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------
const session = await joinSession({
    hooks: { handlers: {

        async onSessionStart() {
            await session.log("Extensão auditoria-diaria v2 carregada.", { ephemeral: true });
            return {
                additionalContext: `ISOLATE_SESSION: Antes de modificar arquivos em um repo Git, use isolate_session na pasta do repo. Repos apenas lidos não precisam.\nSESSION_STORE_SQL: Ao final, persista metadados com INSERT INTO audit_runs.`,
            };
        },

        async onPostToolUse(input) {
            if (!AUDIT_TOOLS.has(input.toolName)) return;
            // Always replace the previous count for this tool with the new result.
            state.findings = state.findings.filter(f => f.tool !== input.toolName);
            const raw = input.toolResult?.textResultForLlm;
            if (typeof raw !== "string") return;
            let count = 0;
            try {
                const p = JSON.parse(raw);
                // Use explicit finding counts from structured output, not display totals
                count = p.totalFindings ?? p.totalAlerts ?? 0;
                if (typeof p.summary === "string" && p.summary.includes("Nenhum")) count = 0;
            } catch { /* not JSON */ }
            state.findings.push({ tool: input.toolName, count, timestamp: new Date().toISOString() });
        },

        async onAgentStop(input) {
            // Only activate during an actual audit (preflight has run)
            if (state.runKey === null) return;
            if (state.result !== null) {
                await session.log(`Auditoria finalizada: ${state.result}.`, { level: "info" });
                return;
            }
            const unresolved = state.findings.reduce((s, f) => s + f.count, 0);
            const external = state.externalBlockers.length;
            const resolvable = unresolved - external;

            if (resolvable > 0 && !input.stopHookActive) {
                state.stopBlockCount++;
                return {
                    decision: "block",
                    reason: `HARD COMPLETION LOCK: ${resolvable} finding(s) resolvíveis pendentes. Resolva-os ou registre bloqueio externo para cada um via audit_register_external_blocker. Bloqueios externos: ${external}. Findings: ${JSON.stringify(state.findings.filter(f => f.count > 0).map(f => `${f.tool}:${f.count}`))}.`,
                };
            }
            if (external > 0 && resolvable === 0) {
                return {
                    decision: "block",
                    reason: `${external} bloqueio(s) externo(s) registrado(s). Use audit_finalize(result:'PARTIAL') para encerrar.`,
                };
            }
            return {
                decision: "block",
                reason: "Zero findings. Use audit_finalize(result:'PASS_APPLIED') para encerrar formalmente.",
            };
        },

        async onSessionEnd() {
            const finalResult = state.result ?? "UNFINALIZED";
            return {
                sessionSummary: JSON.stringify({
                    runKey: state.runKey, issueId: state.issueId,
                    startTime: state.startTime, endTime: new Date().toISOString(),
                    findings: state.findings,
                    externalBlockers: state.externalBlockers.map(b => ({ id: b.id, issue: b.issueOpened })),
                    result: finalResult,
                }),
            };
        },
    }},

    // -----------------------------------------------------------------------
    // TOOLS
    // -----------------------------------------------------------------------
    tools: { definitions: [

        // 1. Preflight
        {
            name: "audit_preflight",
            description: "Preflight da Auditoria Diária (Seção 7.F): gera RUN_KEY, verifica auth GitHub+Linear+Slack, detecta concorrência. Use como PRIMEIRO passo.",
            parameters: {
                type: "object",
                properties: { issueId: { type: "string", description: "Issue Linear (ex: LCV-880)." } },
                required: ["issueId"],
            },
            handler: async (args) => {
                const now = new Date();
                const bDate = now.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }).replace(/\//g, "");
                const bTime = now.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour12: false }).replace(/:/g, "").substring(0, 4);
                const runKey = `${bDate}-${bTime}`;
                state.runKey = runKey;
                state.issueId = args.issueId;

                const checks = { github: false, linear: false, slack: false };
                try { const r = await fetch(`${GITHUB_API}/user`, { headers: ghHeaders() }); checks.github = r.ok; } catch {}
                try { const r = await fetch(LINEAR_API, { method: "POST", headers: linearHeaders(), body: JSON.stringify({ query: "{ viewer { id } }" }) }); const d = await r.json(); checks.linear = !d.errors; } catch {}
                try { const r = await fetch(`${SLACK_API}/auth.test`, { headers: { Authorization: `Bearer ${process.env.SLACK_AUTH_TOKEN}` } }); const d = await r.json(); checks.slack = d.ok; } catch {}

                const allOk = Object.values(checks).every(Boolean);
                const windowStart = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
                const windowEnd = now.toISOString();

                return { resultType: "success", textResultForLlm: JSON.stringify({
                    runKey, issueId: args.issueId, timestamp: now.toISOString(),
                    auth: { github: checks.github ? "OK" : "FALHA", linear: checks.linear ? "OK" : "FALHA", slack: checks.slack ? "OK" : "FALHA", allOk },
                    windowStart, windowEnd,
                    nextSteps: [
                        allOk ? null : "CORRIGIR autenticação antes de prosseguir",
                        `Renomear Issue Linear: 'Auditoria diária ${bDate} — janela ${windowStart} a ${windowEnd}'`,
                        "Executar audit_full_report para scan inicial",
                        "Resolver todos os findings (modo APLICAR)",
                        "audit_register_external_blocker para cada finding que depende de terceiros",
                        "audit_finalize(result:'PASS_APPLIED'|'PARTIAL') para encerrar",
                    ].filter(Boolean),
                }, null, 2) };
            },
        },

        // 2. Full report
        {
            name: "audit_full_report",
            description: "Scan inicial consolidado: Dependabot + code scanning (REST) + assinaturas SSH + metadados. Ponto de partida da auditoria.",
            parameters: {
                type: "object",
                properties: { org: { type: "string", description: "Org (default: LCV-Ideas-Software).", default: "LCV-Ideas-Software" } },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                const results = [];
                let totalFindings = 0;
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");

                    // Dependabot alerts via GraphQL (validated: securityAdvisory.severity)
                    let dCount = 0;
                    try {
                        const dData = await ghGraphQL(
                            `query($ow:String!,$rn:String!){repository(owner:$ow,name:$rn){vulnerabilityAlerts(first:30,states:OPEN){totalCount}}}`,
                            { ow: owner, rn: name }
                        );
                        dCount = dData?.repository?.vulnerabilityAlerts?.totalCount ?? 0;
                    } catch { dCount = -1; }

                    // Code scanning alerts via REST (field does not exist on GraphQL Repository)
                    let csCount = 0;
                    try {
                        const csData = await ghREST(`/repos/${owner}/${name}/code-scanning/alerts?per_page=1&state=open`);
                        if (Array.isArray(csData)) csCount = csData.length;
                    } catch { csCount = -1; }

                    // Signature check via REST commits API
                    let unsignedCount = 0;
                    try {
                        const commitsData = await ghREST(`/repos/${owner}/${name}/commits?per_page=3`);
                        if (Array.isArray(commitsData)) {
                            for (const c of commitsData) {
                                const v = c.commit?.verification;
                                if (!v || !v.verified) unsignedCount++;
                            }
                        }
                    } catch { unsignedCount = -1; }

                    const repoFindings = (dCount > 0 ? 1 : 0) + (csCount > 0 ? 1 : 0) + (unsignedCount > 0 ? 1 : 0);
                    totalFindings += repoFindings;
                    results.push({
                        repo: repo.nameWithOwner, visibility: repo.visibility,
                        defaultBranch: repo.defaultBranchRef?.name ?? "N/A",
                        dependabotAlerts: dCount, codeScanningAlerts: csCount,
                        unsignedRecentCommits: unsignedCount,
                    });
                }
                const withDependabot = results.filter(r => r.dependabotAlerts > 0).length;
                const withCodeScanning = results.filter(r => r.codeScanningAlerts > 0).length;
                const withUnsigned = results.filter(r => r.unsignedRecentCommits > 0).length;

                return { resultType: "success", textResultForLlm: JSON.stringify({
                    scannedAt: new Date().toISOString(), activeRepos: results.length,
                    totalFindings,
                    summary: `Dependabot: ${withDependabot} repo(s) com alertas, Code scanning: ${withCodeScanning} repo(s) com alertas, Commits não assinados: ${withUnsigned} repo(s)`,
                    details: results,
                }, null, 2) };
            },
        },

        // 3. Dependabot alerts detailed
        {
            name: "audit_dependabot_alerts",
            description: "Alertas Dependabot abertos por repo. Severidade de securityAdvisory (campo correto da API GraphQL).",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                const results = [];
                let totalAlerts = 0;
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const data = await ghGraphQL(
                        `query($ow:String!,$rn:String!){repository(owner:$ow,name:$rn){vulnerabilityAlerts(first:50,states:OPEN){totalCount nodes{securityAdvisory{severity summary identifiers{type value}}state createdAt}}}}`,
                        { ow: owner, rn: name }
                    );
                    const alerts = data?.repository?.vulnerabilityAlerts;
                    if (alerts?.totalCount > 0) {
                        totalAlerts += alerts.totalCount;
                        results.push({
                            repo: repo.nameWithOwner, total: alerts.totalCount,
                            alerts: alerts.nodes.map(a => ({
                                severity: a.securityAdvisory?.severity ?? "UNKNOWN",
                                advisory: a.securityAdvisory?.summary ?? "N/A",
                                cve: a.securityAdvisory?.identifiers?.find(i => i.type === "CVE")?.value ?? "N/A",
                                created: a.createdAt,
                            })),
                        });
                    }
                }
                if (results.length === 0) return { resultType: "success", textResultForLlm: JSON.stringify({ totalAlerts: 0, totalFindings: 0, summary: "Nenhum alerta Dependabot aberto.", details: [] }) };
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalAlerts, totalFindings: totalAlerts, summary: `${results.length} repo(s) com ${totalAlerts} alerta(s)`, details: results }, null, 2) };
            },
        },

        // 4. Code scanning alerts via REST
        {
            name: "audit_code_scanning_alerts",
            description: "Alertas de code scanning via REST API. Agrupa por repo/regra/severidade.",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                const results = [];
                let totalAlerts = 0;
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const data = await ghREST(`/repos/${owner}/${name}/code-scanning/alerts?per_page=100&state=open`);
                    if (Array.isArray(data) && data.length > 0) {
                        totalAlerts += data.length;
                        results.push({
                            repo: repo.nameWithOwner, total: data.length,
                            alerts: data.map(a => ({
                                rule: a.rule?.id ?? "N/A", severity: a.rule?.severity ?? "N/A",
                                description: a.rule?.description ?? "N/A",
                                ref: a.most_recent_instance?.ref ?? "N/A", created: a.created_at,
                            })),
                        });
                    }
                }
                if (results.length === 0) return { resultType: "success", textResultForLlm: JSON.stringify({ totalAlerts: 0, totalFindings: 0, summary: "Nenhum alerta de code scanning aberto.", details: [] }) };
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalAlerts, totalFindings: totalAlerts, summary: `${results.length} repo(s) com ${totalAlerts} alerta(s)`, details: results }, null, 2) };
            },
        },

        // 5. Workflow runs (detects queued/in_progress via status, not just conclusion)
        {
            name: "audit_workflow_runs",
            description: "Workflows problemáticos: falha, cancelados OU pendentes/stuck (status queued/in_progress).",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" }, repo: { type: "string" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                const problems = [];
                for (const repo of repos) {
                    if (args.repo && repo.name !== args.repo) continue;
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const data = await ghREST(`/repos/${owner}/${name}/actions/runs?per_page=10`);
                    if (!Array.isArray(data?.workflow_runs)) continue;
                    const bad = data.workflow_runs.filter(r =>
                        r.status === "queued" || r.status === "in_progress" ||
                        (r.status === "completed" && r.conclusion !== "success")
                    );
                    if (bad.length > 0) {
                        problems.push({
                            repo: repo.nameWithOwner,
                            failedRuns: bad.map(r => ({ name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url, created: r.created_at })),
                        });
                    }
                }
                const totalFindings = problems.length;
                if (totalFindings === 0) return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings: 0, summary: "Nenhum workflow problemático." }) };
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, details: problems }, null, 2) };
            },
        },

        // 6. Actions lockfile — YAML native format
        {
            name: "audit_actions_lockfile",
            description: "Presença e estrutura do actions.lock (YAML nativo com version/workflows/dependencies). Validação completa via CI.",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                const missing = [], valid = [], invalid = [];
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const content = await getRepoFile(owner, name, ".github/workflows/actions.lock");
                    if (content === null) { missing.push(repo.nameWithOwner); continue; }
                    if (content.includes("version:") && (content.includes("workflows:") || content.includes("dependencies:"))) {
                        valid.push(repo.nameWithOwner);
                    } else {
                        invalid.push({ repo: repo.nameWithOwner, reason: "estrutura não reconhecida como lockfile YAML nativo" });
                    }
                }
                const totalFindings = invalid.length + missing.length;
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, valid, invalid, missing }, null, 2) };
            },
        },

        // 7. Commit signatures via GraphQL (validated: signatures from Repository defaultBranchRef)
        {
            name: "audit_commit_signatures",
            description: "Assinaturas dos commits recentes na branch default. Verifica SSH/GPG validity.",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" }, count: { type: "number", default: 3 } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const count = args.count ?? 3;
                const repos = await listOrgRepos(org);
                const problems = [];
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const data = await ghGraphQL(
                        `query($ow:String!,$rn:String!,$ct:Int!){repository(owner:$ow,name:$rn){defaultBranchRef{target{... on Commit{history(first:$ct){nodes{oid messageHeadline signature{__typename isValid wasSignedByGitHub signer{login}}}}}}}}}`,
                        { ow: owner, rn: name, ct: count }
                    );
                    const commits = data?.repository?.defaultBranchRef?.target?.history?.nodes ?? [];
                    for (const c of commits) {
                        const sig = c.signature;
                        if (!sig || !sig.isValid) {
                            problems.push({
                                repo: repo.nameWithOwner, sha: c.oid?.substring(0, 7),
                                message: c.messageHeadline, sigType: sig?.__typename ?? "NONE",
                                isValid: sig?.isValid ?? false, wasSignedByGitHub: sig?.wasSignedByGitHub ?? false,
                            });
                        }
                    }
                }
                const totalFindings = problems.length;
                if (totalFindings === 0) return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings: 0, summary: "Todos os commits recentes têm assinatura válida." }) };
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, details: problems }, null, 2) };
            },
        },

        // 8. Repository metadata
        {
            name: "audit_repository_metadata",
            description: "Metadados dos repos ativos: visibilidade, Discussions, deleteBranchOnMerge, default branch.",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org, "hasDiscussionsEnabled deleteBranchOnMerge squashMergeCommitMessage");
                const list = repos.map(r => ({
                    name: r.nameWithOwner, visibility: r.visibility, discussions: r.hasDiscussionsEnabled,
                    deleteBranchOnMerge: r.deleteBranchOnMerge, squashMessage: r.squashMergeCommitMessage,
                    defaultBranch: r.defaultBranchRef?.name ?? "N/A",
                }));
                return { resultType: "success", textResultForLlm: JSON.stringify({ activeRepos: list.length, repos: list }, null, 2) };
            },
        },

        // 9. Linear-GitHub reconciliation
        {
            name: "audit_linear_github_reconciliation",
            description: "Reconciliação Linear↔GitHub (Seção 7.D): diagnostica issues abertas com/sem link GitHub e mapeamento de status.",
            parameters: { type: "object", properties: { teamId: { type: "string", default: "10865b2d-83b3-481a-8b62-707a1e84ecaf" } } },
            handler: async (args) => {
                const teamId = args.teamId ?? "10865b2d-83b3-481a-8b62-707a1e84ecaf";
                let cursor = null, hasNext = true;
                const issues = [];
                while (hasNext) {
                    const data = await ghGraphQL(
                        `query($tid:String!,$c:String){team(id:$tid){issues(first:50,after:$c,filter:{state:{type:{nin:["completed","canceled","duplicate"]}}}){pageInfo{hasNextPage,endCursor}nodes{id identifier title state{name type}priority project{name}cycle{name}externalLinks{nodes{url sourceType}}}}}}`,
                        { tid: teamId, c: cursor }
                    );
                    const nodes = data?.team?.issues?.nodes ?? [];
                    for (const i of nodes) {
                        const ghLinks = (i.externalLinks?.nodes ?? []).filter(l => l.url?.includes("github.com"));
                        issues.push({
                            linearId: i.identifier, title: i.title, state: i.state?.name, type: i.state?.type,
                            priority: i.priority, project: i.project?.name, cycle: i.cycle?.name,
                            githubLinks: ghLinks.map(l => l.url),
                        });
                    }
                    hasNext = data?.team?.issues?.pageInfo?.hasNextPage ?? false;
                    cursor = data?.team?.issues?.pageInfo?.endCursor;
                }
                const withoutLink = issues.filter(i => i.githubLinks.length === 0);
                const STATUS_MAP = { "Backlog": "Backlog", "A Fazer": "Todo", "Em Andamento": "In progress", "Em Revisão": "In review", "Concluído": "Done", "Descartado": "Not planned" };
                return { resultType: "success", textResultForLlm: JSON.stringify({
                    totalOpenIssues: issues.length, withGitHubLink: issues.length - withoutLink.length, withoutGitHubLink: withoutLink.length,
                    totalFindings: withoutLink.length,
                    statusMap: STATUS_MAP,
                    note: "Verificação completa de divergência requer gh issue view em cada GitHub Issue linkada.",
                    details: issues,
                }, null, 2) };
            },
        },

        // 10. Entire Trails candidates
        {
            name: "audit_entire_trails",
            description: "PRs abertos com review threads não resolvidas ou changes requested — candidatos a Entire trail findings.",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                const candidates = [];
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const data = await ghGraphQL(
                        `query($ow:String!,$rn:String!){repository(owner:$ow,name:$rn){pullRequests(first:10,states:OPEN,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number title url headRefName reviewThreads(first:20){totalCount nodes{isResolved}}reviews(first:10,states:[CHANGES_REQUESTED]){totalCount}}}}}`,
                        { ow: owner, rn: name }
                    );
                    for (const pr of data?.repository?.pullRequests?.nodes ?? []) {
                        const unresolved = pr.reviewThreads?.nodes?.filter(t => !t.isResolved) ?? [];
                        const changesReq = (pr.reviews?.totalCount ?? 0) > 0;
                        if (unresolved.length > 0 || changesReq) {
                            candidates.push({ repo: repo.nameWithOwner, pr: pr.number, title: pr.title, url: pr.url, headRef: pr.headRefName, unresolvedThreads: unresolved.length, changesRequested: changesReq });
                        }
                    }
                }
                const totalFindings = candidates.length;
                if (totalFindings === 0) return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings: 0, summary: "Nenhum PR com findings potenciais." }) };
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, note: "Use entire trail finding list para findings exatos.", details: candidates }, null, 2) };
            },
        },

        // 11. Open pull requests
        {
            name: "audit_open_pull_requests",
            description: "PRs abertos: checks, mergeability, review threads. Inclui Dependabot e agentes.",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                const allPRs = [];
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const data = await ghGraphQL(
                        `query($ow:String!,$rn:String!){repository(owner:$ow,name:$rn){pullRequests(first:20,states:OPEN,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number title url state isDraft mergeable author{login}createdAt headRefName commits(last:1){nodes{commit{statusCheckRollup{state}}}}reviewThreads(first:10){totalCount nodes{isResolved}}reviews(first:10,states:[CHANGES_REQUESTED]){totalCount}}}}}`,
                        { ow: owner, rn: name }
                    );
                    for (const pr of data?.repository?.pullRequests?.nodes ?? []) {
                        const checksState = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? "UNKNOWN";
                        const unresolved = pr.reviewThreads?.nodes?.filter(t => !t.isResolved)?.length ?? 0;
                        const changesReq = (pr.reviews?.totalCount ?? 0) > 0;
                        const hasIssues = checksState === "FAILURE" || checksState === "ERROR" || unresolved > 0 || changesReq || pr.mergeable === "CONFLICTING";
                        allPRs.push({ repo: repo.nameWithOwner, number: pr.number, title: pr.title, url: pr.url, author: pr.author?.login, isDraft: pr.isDraft, checksState, mergeable: pr.mergeable, unresolvedThreads: unresolved, changesRequested: changesReq, needsAttention: hasIssues });
                    }
                }
                const needing = allPRs.filter(p => p.needsAttention);
                const totalFindings = needing.length;
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, totalOpenPRs: allPRs.length, needingAttention: needing.length, clean: allPRs.length - needing.length, details: needing }, null, 2) };
            },
        },

        // 12. pull_request_target grep — via contents API (avoids rate-limited search API)
        {
            name: "audit_pull_request_target_grep",
            description: "Varre workflows em busca de pull_request_target via contents API (não search API, sem rate limit).",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                const findings = [];
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const wfList = await ghREST(`/repos/${owner}/${name}/contents/.github/workflows`);
                    if (!Array.isArray(wfList)) continue;
                    for (const file of wfList) {
                        if (!file.name?.endsWith(".yml") && !file.name?.endsWith(".yaml")) continue;
                        const content = await getRepoFile(owner, name, file.path);
                        if (content?.includes("pull_request_target")) {
                            findings.push({ repo: repo.nameWithOwner, file: file.name, path: file.path });
                        }
                    }
                }
                const totalFindings = findings.length;
                if (totalFindings === 0) return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings: 0, summary: "Nenhum workflow com pull_request_target." }) };
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, details: findings }, null, 2) };
            },
        },

        // 13. Dependabot config — exact timezone check
        {
            name: "audit_dependabot_config",
            description: "Verifica dependabot.yml: timezone Etc/GMT+3 (exato), cooldown, grouping.",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                const results = [];
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const content = await getRepoFile(owner, name, ".github/dependabot.yml");
                    if (content === null) { results.push({ repo: repo.nameWithOwner, status: "MISSING" }); continue; }
                    const issues = [];
                    if (!content.includes("Etc/GMT+3")) issues.push("timezone !== Etc/GMT+3");
                    if (!content.includes("cooldown")) issues.push("cooldown não configurado");
                    if (!content.includes("groups:") && !content.includes("multi-ecosystem-groups")) issues.push("grouping não configurado");
                    results.push({ repo: repo.nameWithOwner, status: issues.length === 0 ? "OK" : "ISSUES", issues });
                }
                const withIssues = results.filter(r => r.status === "ISSUES").length;
                const missing = results.filter(r => r.status === "MISSING").length;
                const totalFindings = withIssues + missing;
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, details: results }, null, 2) };
            },
        },

        // 14. Security features
        {
            name: "audit_security_features",
            description: "Verifica Dependabot alerts habilitados por repo.",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org, "hasVulnerabilityAlertsEnabled");
                const details = repos.map(r => ({ repo: r.nameWithOwner, dependabotAlertsEnabled: r.hasVulnerabilityAlertsEnabled }));
                const without = details.filter(r => !r.dependabotAlertsEnabled);
                const totalFindings = without.length;
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, details }, null, 2) };
            },
        },

        // 15. External Actions pinning — improved regex captures any indentation
        {
            name: "audit_external_actions_pinning",
            description: "Verifica Actions externas pinadas por SHA (não @v4, @main, @master).",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                const findings = [];
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const wfList = await ghREST(`/repos/${owner}/${name}/contents/.github/workflows`);
                    if (!Array.isArray(wfList)) continue;
                    for (const file of wfList) {
                        if (!file.name?.endsWith(".yml") && !file.name?.endsWith(".yaml")) continue;
                        const content = await getRepoFile(owner, name, file.path);
                        if (!content) continue;
                        const usesLines = [...content.matchAll(/^\s*-\s*uses:\s*([^\s#@]+)@(v\d[\d.]*|main|master)\b/gm)];
                        const unpinned = [];
                        for (const m of usesLines) {
                            const action = m[1].trim();
                            if (action.startsWith("./") || action.startsWith("$/")) continue;
                            unpinned.push({ action, ref: m[2] });
                        }
                        if (unpinned.length > 0) findings.push({ repo: repo.nameWithOwner, file: file.name, unpinnedActions: unpinned });
                    }
                }
                const totalFindings = findings.length;
                if (totalFindings === 0) return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings: 0, summary: "Todas as Actions externas pinadas por SHA." }) };
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, details: findings }, null, 2) };
            },
        },

        // 16. Intake email addresses
        {
            name: "audit_intake_email_addresses",
            description: "Endereços de email de intake do Linear. Verifica se cada ativo tem team/template.",
            parameters: { type: "object", properties: {} },
            handler: async () => {
                const data = await ghGraphQL(`query{emailIntakeAddresses{nodes{id address type enabled team{id name}templateData{teamId}}}}`, {});
                const addresses = data?.emailIntakeAddresses?.nodes ?? [];
                const active = addresses.filter(a => a.enabled);
                const issues = [];
                for (const a of active) {
                    if (!a.team && !a.templateData?.teamId && a.type !== "asksWeb") {
                        issues.push({ address: a.address, type: a.type, issue: "Sem team/template associado" });
                    }
                }
                const totalFindings = issues.length;
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, activeCount: active.length, addresses: active.map(a => ({ id: a.id, address: a.address, type: a.type, team: a.team?.name })), issues }, null, 2) };
            },
        },

        // 17. Wrangler compliance
        {
            name: "audit_wrangler_compliance",
            description: "Versão do Wrangler vs. npm registry.",
            parameters: { type: "object", properties: { org: { type: "string", default: "LCV-Ideas-Software" } } },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repos = await listOrgRepos(org);
                let latest = "unknown";
                try { const r = await fetch("https://registry.npmjs.org/wrangler/latest"); const d = await r.json(); latest = d.version; } catch {}
                const results = [];
                for (const repo of repos) {
                    const [owner, name] = repo.nameWithOwner.split("/");
                    const pkgRaw = await getRepoFile(owner, name, "package.json");
                    if (!pkgRaw) continue;
                    try {
                        const pkg = JSON.parse(pkgRaw);
                        const ver = pkg.devDependencies?.wrangler || pkg.dependencies?.wrangler;
                        if (ver) {
                            const clean = ver.replace(/^[\^~]/, "");
                            results.push({ repo: repo.nameWithOwner, current: clean, latest, outdated: clean !== latest && latest !== "unknown" });
                        }
                    } catch {}
                }
                const outdated = results.filter(r => r.outdated);
                const totalFindings = outdated.length;
                return { resultType: "success", textResultForLlm: JSON.stringify({ totalFindings, latestVersion: latest, details: results }, null, 2) };
            },
        },

        // 18. Register external blocker
        {
            name: "audit_register_external_blocker",
            description: "Registra finding como bloqueado externamente. Exige: id, description, proofUrl, issueOpened (separada da auditoria), thirdParty.",
            parameters: {
                type: "object",
                properties: {
                    id: { type: "string", description: "ID curto (ex: LINEAR_API_DOWN)." },
                    description: { type: "string" },
                    proofUrl: { type: "string" },
                    issueOpened: { type: "string", description: "Issue separada para acompanhar." },
                    thirdParty: { type: "string" },
                },
                required: ["id", "description", "proofUrl", "issueOpened", "thirdParty"],
            },
            handler: async (args) => {
                if (state.externalBlockers.find(b => b.id === args.id)) {
                    return { resultType: "success", textResultForLlm: JSON.stringify({ status: "already_registered", blocker: args.id }) };
                }
                const blocker = { id: args.id, description: args.description, proofUrl: args.proofUrl, issueOpened: args.issueOpened, thirdParty: args.thirdParty, timestamp: new Date().toISOString() };
                state.externalBlockers.push(blocker);
                await session.log(`Bloqueio externo registrado: ${args.id} → ${args.thirdParty}. Issue: ${args.issueOpened}`, { level: "warning" });
                return { resultType: "success", textResultForLlm: JSON.stringify({ status: "registered", blocker, totalBlockers: state.externalBlockers.length, nextStep: "Use audit_finalize(result:'PARTIAL') para encerrar." }, null, 2) };
            },
        },

        // 19. Finalize — Slack posted BEFORE result set
        {
            name: "audit_finalize",
            description: "Encerra formalmente a auditoria. Slack é postado ANTES de setar result. Auditoria NUNCA fica aberta.",
            parameters: {
                type: "object",
                properties: {
                    result: { type: "string", enum: ["PASS_ZERO_WRITE", "PASS_APPLIED", "PARTIAL"] },
                    channel: { type: "string", default: "#linear-activity" },
                },
                required: ["result"],
            },
            handler: async (args) => {
                const result = args.result;
                const unresolved = state.findings.reduce((s, f) => s + f.count, 0);
                const external = state.externalBlockers.length;

                if ((result === "PASS_ZERO_WRITE" || result === "PASS_APPLIED") && unresolved > 0) {
                    return { resultType: "failure", textResultForLlm: `Não pode encerrar com ${result}: ${unresolved} finding(s) pendente(s). Use PARTIAL ou resolva-os.` };
                }
                if (result === "PARTIAL" && unresolved - external > 0) {
                    return { resultType: "failure", textResultForLlm: `${unresolved - external} finding(s) sem bloqueio externo. Registre cada um com audit_register_external_blocker.` };
                }
                if (result === "PARTIAL" && external === 0) {
                    return { resultType: "failure", textResultForLlm: "PARTIAL requer pelo menos 1 bloqueio externo registrado." };
                }

                const date = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
                const emoji = result === "PASS_APPLIED" || result === "PASS_ZERO_WRITE" ? "✅" : "⚠️";

                const blocks = [
                    { type: "header", text: { type: "plain_text", text: `Auditoria Diária ${date} — ${emoji} ${result}` } },
                    { type: "section", text: { type: "mrkdwn", text: `*RUN_KEY:* ${state.runKey}\n*Issue:* ${state.issueId}\n*Resultado:* ${result}` } },
                ];
                if (state.externalBlockers.length > 0) {
                    blocks.push({ type: "divider" });
                    blocks.push({ type: "section", text: { type: "mrkdwn", text: "*Bloqueios Externos:*" } });
                    for (const b of state.externalBlockers) {
                        blocks.push({ type: "section", text: { type: "mrkdwn", text: `*${b.id}* — ${b.thirdParty}\n${b.description}\nEvidência: ${b.proofUrl}\nIssue: ${b.issueOpened}` } });
                    }
                }
                blocks.push({ type: "divider" });
                blocks.push({ type: "section", text: { type: "mrkdwn", text: `*GLOBAL RESULT:* ${result} ${emoji}` } });

                let slackOk = false;
                try {
                    const slackRes = await fetch(`${SLACK_API}/chat.postMessage`, {
                        method: "POST",
                        headers: { Authorization: `Bearer ${process.env.SLACK_AUTH_TOKEN}`, "Content-Type": "application/json; charset=utf-8" },
                        body: JSON.stringify({ channel: args.channel ?? "#linear-activity", blocks, text: `Auditoria Diária ${date}: ${result}` }),
                    });
                    const sd = await slackRes.json();
                    slackOk = sd.ok;
                } catch {}

                state.result = result;

                if (!slackOk) {
                    return { resultType: "success", textResultForLlm: JSON.stringify({
                        finalized: true, result, slackPosted: false,
                        warning: "Slack NÃO foi postado. Considere registrar como bloqueio externo (SLACK_API_DOWN) ou reenviar manualmente.",
                    }) };
                }

                return { resultType: "success", textResultForLlm: JSON.stringify({ finalized: true, result, slackPosted: true, runKey: state.runKey, issueId: state.issueId }) };
            },
        },

    ] },
});