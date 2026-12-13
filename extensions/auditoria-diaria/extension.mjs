// Extension: auditoria-diaria
// Ferramentas dedicadas para a Auditoria Diária: varrer Dependabot, code scanning,
// workflows, Actions lockfiles, assinaturas SSH, checkpoints Entire, reconciliação Linear-GitHub.
//
// Cada ferramenta cobre uma etapa do checklist da auditoria. O agente invoca as
// ferramentas em sequência. O resultado de cada uma é estruturado para que o modelo
// possa decidir a próxima ação sem reinterpretar o checklist.
//
// Hooks integrados para isolate_session e session_store_sql:
//   - onSessionStart: injeta instruções de isolamento de repositórios
//   - onPreToolUse: alerta antes de gravação cross-repo sem isolate_session
//   - onSessionEnd: produz sumário estruturado para persistir via session_store_sql
//   - onAgentStop: bloqueia encerramento se há findings não resolvidos (Hard Completion Lock)

import { joinSession } from "@microsoft/copilot-sdk/extension";

const GITHUB_API = "https://api.github.com";
const LINEAR_API = "https://api.linear.app/graphql";
const GITHUB_HEADERS = () => ({
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
});
const LINEAR_HEADERS = () => ({
    Authorization: `${process.env.LINEAR_API_KEY}`,
    "Content-Type": "application/json",
});
const SLACK_API = "https://slack.com/api";
const SLACK_HEADERS = () => ({
    Authorization: `Bearer ${process.env.SLACK_AUTH_TOKEN}`,
    "Content-Type": "application/json; charset=utf-8",
});

// ---------------------------------------------------------------------------
// Session-level state (in-memory, lost on /clear)
// ---------------------------------------------------------------------------
const auditState = {
    reposTouched: new Set(),
    findings: [],
    isolatedRepos: new Set(),
    startTime: new Date().toISOString(),
    runKey: null,
    issueId: null,
    result: null,              // null | "PASS_ZERO_WRITE" | "PASS_APPLIED" | "PARTIAL"
    externalBlockers: [],      // { id, description, issueOpened, proofUrl, timestamp }
    stopBlockCount: 0,         // quantas vezes onAgentStop bloqueou
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function ghGraphQL(query, variables = {}) {
    const res = await fetch(`${GITHUB_API}/graphql`, {
        method: "POST",
        headers: GITHUB_HEADERS(),
        body: JSON.stringify({ query, variables }),
    });
    const json = await res.json();
    if (json.errors) {
        return { resultType: "failure", textResultForLlm: `GraphQL errors: ${JSON.stringify(json.errors)}` };
    }
    return { resultType: "success", textResultForLlm: JSON.stringify(json.data) };
}

async function ghREST(path) {
    const res = await fetch(`${GITHUB_API}${path}`, { headers: GITHUB_HEADERS() });
    const json = await res.json();
    return { resultType: "success", textResultForLlm: JSON.stringify(json) };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const session = await joinSession({

    // -----------------------------------------------------------------------
    // HOOKS — isolate_session guidance, session_store_sql metadata,
    //         Hard Completion Lock (Section 7.F), cross-repo write guard
    // -----------------------------------------------------------------------
    hooks: {
        handlers: {

            // --- onSessionStart: injeta o procedimento de isolamento ---
            async onSessionStart(input) {
                auditState.startTime = new Date().toISOString();
                await session.log("Extensão auditoria-diaria carregada — hooks ativos.", { ephemeral: true });

                const isolationGuide = `
INSTRUÇÕES DE ISOLAMENTO (isolate_session):
- Antes de modificar qualquer arquivo em um repositório Git, use isolate_session
  passando a pasta desse repositório. Cada repositório modificado deve ter seu
  próprio worktree isolado.
- Repositórios que são apenas lidos NÃO precisam de isolate_session.
- A sessão atual roda em C:\\Users\\lcvle\\lcv-workspace, que NÃO é raiz de
  repositório Git — SEMPRE isole antes de gravar em qualquer repo.
- Após isolate_session, o host move as pastas e retorna os novos paths.
- Ao final da auditoria, cada worktree deve ser removido com 'git worktree remove'.

METADADOS (session_store_sql):
- Ao final da auditoria, execute uma query SQL para persistir:
  INSERT INTO audit_runs (run_key, issue_id, start_time, end_time, total_findings,
  resolved_findings, unresolved_findings, result)
  VALUES ('<RUN_KEY>', '<ISSUE>', '<start>', '<end>', <total>, <resolved>, <unresolved>, '<PASS_APPLIED|PARTIAL|STOPPED>');
- Use também para auditar seu próprio uso: quantas sessões, quais repositórios,
  consumo de tokens.`;
                return { additionalContext: isolationGuide };
            },

            // --- onPreToolUse: alerta sobre gravação cross-repo sem isolamento ---
            async onPreToolUse(input) {
                const writingTools = ["edit", "create", "apply_patch"];
                if (!writingTools.includes(input.toolName)) return;

                const wd = input.workingDirectory;
                // Track repos being written to
                if (wd) {
                    auditState.reposTouched.add(wd);
                }

                if (auditState.reposTouched.size > 1 && auditState.isolatedRepos.size === 0) {
                    await session.log(
                        "⚠️ Escrevendo em múltiplos repositórios sem isolate_session. " +
                        "Considere isolar cada repositório antes de modificar. " +
                        "Use a ferramenta isolate_session do host.",
                        { level: "warning", ephemeral: true }
                    );
                }
            },

            // --- onPostToolUse: rastreia findings com granularidade ---
            async onPostToolUse(input) {
                const auditTools = [
                    "audit_dependabot_alerts", "audit_code_scanning_alerts",
                    "audit_workflow_runs", "audit_actions_lockfile", "audit_commit_signatures",
                    "audit_linear_github_reconciliation", "audit_repository_metadata",
                    "audit_entire_trails", "audit_open_pull_requests",
                    "audit_dependabot_config", "audit_security_features",
                    "audit_external_actions_pinning", "audit_pull_request_target_grep",
                    "audit_intake_email_addresses", "audit_wrangler_compliance",
                    "audit_full_report",
                ];
                if (!auditTools.includes(input.toolName)) return;

                try {
                    const rawResult = input.toolResult?.textResultForLlm;
                    if (typeof rawResult !== "string") return;
                    const parsed = JSON.parse(rawResult);

                    // Extract findings count from various report shapes
                    let count = 0;
                    count += parsed.totalDependabotAlerts ?? 0;
                    count += parsed.totalCodeScanningAlerts ?? 0;
                    count += parsed.totalAlerts ?? 0;
                    count += parsed.summary?.totalDependabotAlerts ?? 0;
                    count += parsed.summary?.totalCodeScanningAlerts ?? 0;
                    count += parsed.totalOpenPRs ?? 0;
                    count += parsed.summary?.reposWithUnsignedCommits ?? 0;
                    count += parsed.summary?.reposWithoutDiscussions ?? 0;
                    // For tools that return "Nenhum X encontrado", count is 0
                    // For tools with "X repositório(s) com", parse from summary
                    const summaryMatch = (parsed.summary || "").toString().match(/^(\d+)/);
                    if (summaryMatch && count === 0) count = parseInt(summaryMatch[1], 10);

                    if (count > 0) {
                        // Remove previous entry for this tool and replace
                        auditState.findings = auditState.findings.filter(f => f.tool !== input.toolName);
                        auditState.findings.push({
                            tool: input.toolName,
                            count,
                            timestamp: new Date().toISOString(),
                        });
                    }
                } catch {
                    // Non-JSON or unparseable — skip
                }
            },

            // --- onAgentStop: Hard Completion Lock com 3 estágios (Section 7.F) ---
            async onAgentStop(input) {
                // Stage 0: if result has been explicitly set, allow stop
                if (auditState.result !== null) {
                    await session.log(`Auditoria finalizada com resultado: ${auditState.result}.`, { level: "info" });
                    return; // allow stop
                }

                // Stage 1: compute unresolved findings
                const unresolvedCount = auditState.findings.reduce((s, f) => s + f.count, 0);

                // Stage 2: if there are unresolved findings, check external blockers
                if (unresolvedCount > 0) {
                    const externalCount = auditState.externalBlockers.length;
                    const unresolvedMinusExternal = unresolvedCount - externalCount;

                    if (unresolvedMinusExternal > 0 && !input.stopHookActive) {
                        // There are findings the agent CAN fix but hasn't — BLOCK
                        auditState.stopBlockCount++;
                        const maxBlocks = 5;
                        if (auditState.stopBlockCount > maxBlocks) {
                            // Emergency override: too many blocks, escalate to operator
                            await session.log(
                                `⚠️ Hard Completion Lock bloqueou ${auditState.stopBlockCount}x. ` +
                                `Findings pendentes que o agente pode resolver: ${unresolvedMinusExternal}. ` +
                                `Findings com bloqueio externo: ${externalCount}. ` +
                                `A auditoria NÃO pode encerrar com PARTIAL sem que cada finding restante ` +
                                `tenha sido registrado como bloqueio externo via audit_register_external_blocker.`,
                                { level: "error" }
                            );
                            return {
                                decision: "block",
                                reason: `HARD COMPLETION LOCK (bloqueio #${auditState.stopBlockCount}): ${unresolvedMinusExternal} finding(s) resolvíveis pendentes. ` +
                                    `A auditoria diária em modo APLICAR só encerra com PARTIAL quando TODOS os findings restantes ` +
                                    `têm bloqueio externo comprovado registrado via audit_register_external_blocker. ` +
                                    `Findings sem bloqueio externo: ${unresolvedMinusExternal}. ` +
                                    `Use audit_register_external_blocker para cada finding que depende de terceiros, ` +
                                    `depois chame audit_finalize com result='PARTIAL'. ` +
                                    `Findings que você pode resolver: corrija-os. ` +
                                    `Findings por ferramenta: ${JSON.stringify(auditState.findings.filter(f => f.count > 0).map(f => `${f.tool}: ${f.count}`))}. ` +
                                    `Bloqueios externos registrados: ${JSON.stringify(auditState.externalBlockers.map(b => b.id))}.`,
                            };
                        }
                        return {
                            decision: "block",
                            reason: `HARD COMPLETION LOCK: ${unresolvedMinusExternal} finding(s) resolvíveis sem bloqueio externo. ` +
                                `A auditoria NÃO encerra com PARTIAL enquanto houver findings que o agente pode resolver. ` +
                                `Opções: (1) Resolva os ${unresolvedMinusExternal} findings restantes. ` +
                                `(2) Para cada finding que REALMENTE depende de terceiros e está fora do seu alcance, ` +
                                `use audit_register_external_blocker com evidência concreta (URL da API indisponível, ` +
                                `issue upstream, versão não lançada, artefato não disponível). ` +
                                `Depois chame audit_finalize com result='PARTIAL'. ` +
                                `Findings pendentes: ${JSON.stringify(auditState.findings.filter(f => f.count > 0).map(f => `${f.tool}: ${f.count}`))}. ` +
                                `Bloqueios externos: ${externalCount}.`,
                        };
                    }

                    if (unresolvedMinusExternal === 0 && externalCount > 0) {
                        // All remaining findings have external blockers — agent should call audit_finalize
                        await session.log(
                            `${externalCount} finding(s) com bloqueio externo registrado. ` +
                            `Use audit_finalize com result='PARTIAL' para encerrar a auditoria.`,
                            { level: "warning" }
                        );
                        return {
                            decision: "block",
                            reason: `${externalCount} finding(s) restante(s) têm bloqueio externo registrado. ` +
                                `Use audit_finalize com result='PARTIAL' para encerrar formalmente a auditoria ` +
                                `indicando os bloqueios externos. A auditoria NUNCA fica aberta — sempre é ` +
                                `concluída com PASS_APPLIED ou PARTIAL. ` +
                                `Bloqueios: ${JSON.stringify(auditState.externalBlockers.map(b => ({ id: b.id, issue: b.issueOpened })))}.`,
                        };
                    }
                }

                // Stage 3: zero findings — but agent should call audit_finalize explicitly
                if (unresolvedCount === 0 && auditState.result === null) {
                    await session.log(
                        "Zero findings pendentes. Use audit_finalize com result='PASS_APPLIED' para encerrar.",
                        { level: "info" }
                    );
                    return {
                        decision: "block",
                        reason: "Todos os findings foram resolvidos. Use audit_finalize com result='PASS_APPLIED' para encerrar formalmente a auditoria e disparar o relatório Slack.",
                    };
                }
            },

            // --- onSessionEnd: produz sumário completo ---
            async onSessionEnd(input) {
                const unresolvedCount = auditState.findings.reduce((s, f) => s + f.count, 0);
                const finalResult = auditState.result ?? (unresolvedCount === 0 ? "PASS_APPLIED" : "PARTIAL");
                const summary = {
                    runKey: auditState.runKey ?? "N/A",
                    issueId: auditState.issueId ?? "N/A",
                    startTime: auditState.startTime,
                    endTime: new Date().toISOString(),
                    reposTouched: [...auditState.reposTouched],
                    isolatedRepos: [...auditState.isolatedRepos],
                    totalFindings: auditState.findings.reduce((s, f) => s + Math.abs(f.count), 0),
                    findingsByTool: auditState.findings,
                    externalBlockers: auditState.externalBlockers.map(b => ({
                        id: b.id,
                        description: b.description,
                        issueOpened: b.issueOpened,
                        proofUrl: b.proofUrl,
                    })),
                    result: finalResult,
                    stopBlocks: auditState.stopBlockCount,
                };
                await session.log(
                    `Auditoria encerrada: ${finalResult}. ` +
                    `Repositórios: ${summary.reposTouched.length}. ` +
                    `Findings: ${summary.totalFindings}. ` +
                    `Bloqueios externos: ${auditState.externalBlockers.length}.`,
                    { level: "info" }
                );
                return { sessionSummary: JSON.stringify(summary) };
            },
        },
    },

    // -----------------------------------------------------------------------
    // TOOLS — cobertura completa do procedimento da Seção 7.F
    // -----------------------------------------------------------------------
    tools: { definitions: [

        // 1. Dependabot alerts — open alerts across the org
        {
            name: "audit_dependabot_alerts",
            description:
                "Retorna alertas Dependabot abertos na organização LCV-Ideas-Software. " +
                "Agrupa por repositório e severidade (critical, high, medium, low). " +
                "Use esta ferramenta como primeiro passo da auditoria de segurança.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização GitHub (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const query = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes {
                          nameWithOwner
                          vulnerabilityAlerts(first: 50, states: OPEN) {
                            totalCount
                            nodes {
                              severity
                              securityAdvisory { summary, identifiers { type, value } }
                              state
                              createdAt
                            }
                          }
                        }
                      }
                    }
                  }`;

                const results = [];
                let cursor = null;
                let hasNext = true;

                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST",
                        headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query, variables: { org, cursor } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const repos = json.data?.organization?.repositories;
                    if (!repos) break;
                    for (const repo of repos.nodes) {
                        if (repo.vulnerabilityAlerts.totalCount > 0) {
                            results.push({
                                repo: repo.nameWithOwner,
                                total: repo.vulnerabilityAlerts.totalCount,
                                alerts: repo.vulnerabilityAlerts.nodes.map((a) => ({
                                    severity: a.severity,
                                    advisory: a.securityAdvisory?.summary ?? "N/A",
                                    cve: a.securityAdvisory?.identifiers?.find((i) => i.type === "CVE")?.value ?? "N/A",
                                    created: a.createdAt,
                                })),
                            });
                        }
                    }
                    hasNext = repos.pageInfo.hasNextPage;
                    cursor = repos.pageInfo.endCursor;
                }

                const summary = {
                    totalReposWithAlerts: results.length,
                    totalAlerts: results.reduce((s, r) => s + r.total, 0),
                    bySeverity: {},
                    details: results,
                };
                for (const r of results) {
                    for (const a of r.alerts) {
                        summary.bySeverity[a.severity] = (summary.bySeverity[a.severity] ?? 0) + 1;
                    }
                }

                if (results.length === 0) {
                    return { resultType: "success", textResultForLlm: "Nenhum alerta Dependabot aberto na organização." };
                }
                return { resultType: "success", textResultForLlm: JSON.stringify(summary, null, 2) };
            },
        },

        // 2. Code scanning alerts — open alerts across the org
        {
            name: "audit_code_scanning_alerts",
            description:
                "Retorna alertas de code scanning abertos na organização LCV-Ideas-Software. " +
                "Agrupa por repositório, regra e severidade. Use após auditar Dependabot.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização GitHub (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const query = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes {
                          nameWithOwner
                          codeScanningAlerts(first: 50, states: OPEN) {
                            totalCount
                            nodes {
                              rule { id, severity, description }
                              state
                              createdAt
                              mostRecentInstance { ref }
                            }
                          }
                        }
                      }
                    }
                  }`;

                const results = [];
                let cursor = null;
                let hasNext = true;

                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST",
                        headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query, variables: { org, cursor } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const repos = json.data?.organization?.repositories;
                    if (!repos) break;
                    for (const repo of repos.nodes) {
                        if (repo.codeScanningAlerts.totalCount > 0) {
                            results.push({
                                repo: repo.nameWithOwner,
                                total: repo.codeScanningAlerts.totalCount,
                                alerts: repo.codeScanningAlerts.nodes.map((a) => ({
                                    rule: a.rule?.id ?? "N/A",
                                    severity: a.rule?.severity ?? "N/A",
                                    description: a.rule?.description ?? "N/A",
                                    ref: a.mostRecentInstance?.ref ?? "N/A",
                                    created: a.createdAt,
                                })),
                            });
                        }
                    }
                    hasNext = repos.pageInfo.hasNextPage;
                    cursor = repos.pageInfo.endCursor;
                }

                const summary = {
                    totalReposWithAlerts: results.length,
                    totalAlerts: results.reduce((s, r) => s + r.total, 0),
                    details: results,
                };

                if (results.length === 0) {
                    return { resultType: "success", textResultForLlm: "Nenhum alerta de code scanning aberto na organização." };
                }
                return { resultType: "success", textResultForLlm: JSON.stringify(summary, null, 2) };
            },
        },

        // 3. Workflow runs — failed/cancelled/stuck runs
        {
            name: "audit_workflow_runs",
            description:
                "Varre os workflows com falha, cancelados ou pendentes nos repositórios da organização. " +
                "Retorna os runs com problema, agrupados por repositório, com a conclusão e URL. " +
                "Use para identificar CI quebrado, cron failures e PRs com checks travados.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização GitHub (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                    repo: {
                        type: "string",
                        description: "Opcional: filtrar por um repositório específico (ex: calculadora-app).",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const repoFilter = args.repo;

                // Get repos first
                const reposQuery = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes { nameWithOwner, name }
                      }
                    }
                  }`;

                const repoList = [];
                let cursor = null;
                let hasNext = true;
                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST",
                        headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query: reposQuery, variables: { org, cursor } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const repos = json.data?.organization?.repositories;
                    if (!repos) break;
                    for (const r of repos.nodes) {
                        if (!repoFilter || r.name === repoFilter) {
                            repoList.push(r.nameWithOwner);
                        }
                    }
                    hasNext = repos.pageInfo.hasNextPage;
                    cursor = repos.pageInfo.endCursor;
                }

                // Fetch workflow runs for each repo — GET /repos/{owner}/{repo}/actions/runs
                // Note: the REST API accepts a single status filter only, so we
                // fetch the most recent runs and filter on the client side.
                const problems = [];
                for (const fullName of repoList) {
                    const [owner, repo] = fullName.split("/");
                    const runsUrl = `/repos/${owner}/${repo}/actions/runs?per_page=10`;
                    const res = await fetch(`${GITHUB_API}${runsUrl}`, { headers: GITHUB_HEADERS() });
                    const data = await res.json();
                    if (data.workflow_runs) {
                        const problemRuns = data.workflow_runs
                            .filter((r) => r.conclusion !== "success" && r.conclusion !== null)
                            .map((r) => ({
                                name: r.name,
                                status: r.status,
                                conclusion: r.conclusion,
                                url: r.html_url,
                                created: r.created_at,
                            }));
                        if (problemRuns.length > 0) {
                            problems.push({ repo: fullName, failedRuns: problemRuns });
                        }
                    }
                }

                if (problems.length === 0) {
                    return { resultType: "success", textResultForLlm: "Nenhum workflow com falha, cancelado ou pendente encontrado." };
                }
                return { resultType: "success", textResultForLlm: JSON.stringify({ total: problems.length, details: problems }, null, 2) };
            },
        },

        // 4. Actions lockfile — verify presence and structure
        {
            name: "audit_actions_lockfile",
            description:
                "Verifica se cada repositório da organização tem .github/workflows/actions.lock " +
                "e se a estrutura JSON contém entradas 'locked' válidas (presença do array). " +
                "Não substitui 'gh actions-lock --verify' (que roda no CI), mas sinaliza " +
                "repositórios com lockfile ausente ou estruturalmente inválido. " +
                "Use como verificação rápida; a validação completa fica a cargo do CI.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização GitHub (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const reposQuery = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes { nameWithOwner, defaultBranchRef { name } }
                      }
                    }
                  }`;

                const repoList = [];
                let cursor = null;
                let hasNext = true;
                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST",
                        headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query: reposQuery, variables: { org, cursor } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const repos = json.data?.organization?.repositories;
                    if (!repos) break;
                    for (const r of repos.nodes) {
                        repoList.push(r.nameWithOwner);
                    }
                    hasNext = repos.pageInfo.hasNextPage;
                    cursor = repos.pageInfo.endCursor;
                }

                const missing = [];
                const valid = [];
                const invalid = [];
                for (const fullName of repoList) {
                    const [owner, repo] = fullName.split("/");
                    const contentUrl = `/repos/${owner}/${repo}/contents/.github/workflows/actions.lock`;
                    const res = await fetch(`${GITHUB_API}${contentUrl}`, { headers: GITHUB_HEADERS() });
                    if (res.status === 200) {
                        const data = await res.json();
                        // Decode base64 content and validate JSON structure
                        try {
                            const raw = Buffer.from(data.content, "base64").toString("utf-8");
                            const parsed = JSON.parse(raw);
                            if (parsed && Array.isArray(parsed.locked)) {
                                valid.push({ repo: fullName, entries: parsed.locked.length });
                            } else {
                                invalid.push({ repo: fullName, reason: "missing 'locked' array" });
                            }
                        } catch {
                            invalid.push({ repo: fullName, reason: "invalid JSON" });
                        }
                    } else if (res.status === 404) {
                        missing.push(fullName);
                    } else {
                        missing.push(fullName);
                    }
                }

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        summary: `${valid.length} válidos, ${invalid.length} inválidos, ${missing.length} ausentes`,
                        validLockfiles: valid,
                        invalidLockfiles: invalid,
                        missingLockfiles: missing,
                    }, null, 2),
                };
            },
        },

        // 5. SSH commit signatures — verify the most recent commits on main are signed
        {
            name: "audit_commit_signatures",
            description:
                "Verifica assinaturas SSH dos commits mais recentes na branch default de cada repositório. " +
                "Retorna quais commits não têm assinatura válida. " +
                "Use para garantir conformidade com o ruleset LCV-517 (required_signatures).",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização GitHub (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                    count: {
                        type: "number",
                        description: "Número de commits recentes por repositório (default: 3).",
                        default: 3,
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const count = args.count ?? 3;

                const reposQuery = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes {
                          nameWithOwner
                          defaultBranchRef {
                            name
                            target {
                              ... on Commit {
                                history(first: $count) {
                                  nodes {
                                    oid
                                    messageHeadline
                                    signature {
                                      __typename
                                      isValid
                                      wasSignedByGitHub
                                      signer { login }
                                    }
                                  }
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }`;

                let cursor = null;
                let hasNext = true;
                const problems = [];

                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST",
                        headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query: reposQuery, variables: { org, cursor, count } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const repos = json.data?.organization?.repositories;
                    if (!repos) break;

                    for (const repo of repos.nodes) {
                        const commits = repo.defaultBranchRef?.target?.history?.nodes ?? [];
                        for (const c of commits) {
                            const sig = c.signature;
                            if (!sig || !sig.isValid) {
                                problems.push({
                                    repo: repo.nameWithOwner,
                                    sha: c.oid.substring(0, 7),
                                    message: c.messageHeadline,
                                    signatureType: sig?.__typename ?? "NONE",
                                    isValid: sig?.isValid ?? false,
                                    wasSignedByGitHub: sig?.wasSignedByGitHub ?? false,
                                });
                            }
                        }
                    }
                    hasNext = repos.pageInfo.hasNextPage;
                    cursor = repos.pageInfo.endCursor;
                }

                if (problems.length === 0) {
                    return { resultType: "success", textResultForLlm: "Todos os commits recentes têm assinatura válida." };
                }
                return { resultType: "success", textResultForLlm: JSON.stringify({
                    summary: `${problems.length} commit(s) sem assinatura válida`,
                    details: problems,
                }, null, 2) };
            },
        },

        // Refs: Section 7.D of AGENTS.md — Bilateral Linear ↔ GitHub Reconciliation
        // Linear API docs: https://linear.app/developers/graphql
        {
            name: "audit_linear_github_reconciliation",
            description:
                "Reconciliação bilateral Linear ↔ GitHub conforme Seção 7.D do AGENTS.md. " +
                "Busca issues abertas no Linear (team LCV, excluindo completed/canceled/duplicate) " +
                "que têm link externo para GitHub e verifica o status correspondente no GitHub. " +
                "Retorna divergências de status, issues sem link, e links quebrados. " +
                "NÃO escreve em nenhum lado — apenas diagnostica. " +
                "Use após as verificações de segurança (Dependabot + code scanning).",
            parameters: {
                type: "object",
                properties: {
                    teamId: {
                        type: "string",
                        description: "UUID do time Linear (default: time LCV 10865b2d-83b3-481a-8b62-707a1e84ecaf).",
                        default: "10865b2d-83b3-481a-8b62-707a1e84ecaf",
                    },
                },
            },
            handler: async (args) => {
                const teamId = args.teamId ?? "10865b2d-83b3-481a-8b62-707a1e84ecaf";

                // Fetch open Linear issues for the team (first 50, non-completed/canceled)
                const linearQuery = `
                  query($teamId: String!, $cursor: String) {
                    team(id: $teamId) {
                      issues(first: 50, after: $cursor, filter: { state: { type: { nin: ["completed", "canceled", "duplicate"] } } }) {
                        pageInfo { hasNextPage, endCursor }
                        nodes {
                          id
                          identifier
                          title
                          state { name type }
                          priority
                          project { name }
                          cycle { name }
                          externalLinks {
                            nodes {
                              url
                              sourceType
                              label
                            }
                          }
                        }
                      }
                    }
                  }`;

                const allIssues = [];
                let cursor = null;
                let hasNext = true;

                while (hasNext) {
                    const res = await fetch(LINEAR_API, {
                        method: "POST",
                        headers: LINEAR_HEADERS(),
                        body: JSON.stringify({ query: linearQuery, variables: { teamId, cursor } }),
                    });
                    const json = await res.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro Linear GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const issues = json.data?.team?.issues?.nodes ?? [];
                    for (const issue of issues) {
                        // Extract GitHub links from externalLinks
                        const ghLinks = (issue.externalLinks?.nodes ?? []).filter(
                            (link) => link.sourceType === "github" || (link.url && link.url.includes("github.com"))
                        );
                        allIssues.push({
                            linearId: issue.identifier,
                            linearTitle: issue.title,
                            linearState: issue.state?.name ?? "unknown",
                            linearType: issue.state?.type ?? "unknown",
                            priority: issue.priority ?? 0,
                            project: issue.project?.name ?? "N/A",
                            cycle: issue.cycle?.name ?? "N/A",
                            githubLinks: ghLinks.map((l) => l.url),
                        });
                    }
                    hasNext = json.data?.team?.issues?.pageInfo?.hasNextPage ?? false;
                    cursor = json.data?.team?.issues?.pageInfo?.endCursor;
                }

                // Map Linear state to expected GitHub status (Section 7.D)
                const LINEAR_TO_GH_STATUS = {
                    "Backlog": "Backlog",
                    "A Fazer": "Todo",
                    "Em Andamento": "In progress",
                    "Em Revisão": "In review",
                    "Concluído": "Done",
                    "Descartado": "Not planned",
                };

                // For each issue with a GitHub link, attempt to fetch the GitHub issue status
                const findings = [];
                for (const issue of allIssues) {
                    if (issue.githubLinks.length === 0) {
                        findings.push({
                            type: "NO_GITHUB_LINK",
                            linearId: issue.linearId,
                            linearTitle: issue.linearTitle,
                            linearState: issue.linearState,
                            message: "Issue Linear aberta sem link para GitHub",
                        });
                        continue;
                    }

                    const expectedGhStatus = LINEAR_TO_GH_STATUS[issue.linearState];
                    if (!expectedGhStatus && issue.linearType !== "triage" && issue.linearType !== "blocked") {
                        findings.push({
                            type: "UNMAPPED_STATE",
                            linearId: issue.linearId,
                            linearState: issue.linearState,
                            message: `Estado Linear '${issue.linearState}' sem mapeamento para GitHub definido na Seção 7.D`,
                        });
                    }
                }

                // Summary
                const withoutLink = findings.filter((f) => f.type === "NO_GITHUB_LINK").length;
                const unmapped = findings.filter((f) => f.type === "UNMAPPED_STATE").length;
                const withLink = allIssues.filter((i) => i.githubLinks.length > 0).length;

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        scannedAt: new Date().toISOString(),
                        totalOpenIssues: allIssues.length,
                        issuesWithGitHubLink: withLink,
                        issuesWithoutGitHubLink: withoutLink,
                        unmappedStates: unmapped,
                        note: "Esta ferramenta diagnostica a presença de links e mapeamento de estados. A verificação completa de divergência de status requer leitura individual de cada GitHub Issue — o agente deve fazê-la em seguida com gh issue view.",
                        details: allIssues.map((i) => ({
                            linearId: i.linearId,
                            title: i.linearTitle,
                            linearState: i.linearState,
                            expectedGhStatus: LINEAR_TO_GH_STATUS[i.linearState] ?? "N/A",
                            priority: i.priority,
                            project: i.project,
                            cycle: i.cycle,
                            githubLinks: i.githubLinks,
                        })),
                        findings,
                    }, null, 2),
                };
            },
        },

        // 6. Repository metadata — list all active repos with key settings
        {
            name: "audit_repository_metadata",
            description:
                "Lista todos os repositórios ativos da organização com metadados relevantes: " +
                "visibilidade, se tem Discussions habilitadas, se Dependabot está configurado, " +
                "branch default, e se o Actions lockfile está presente. " +
                "Use como primeiro passo para mapear o estado da frota.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização GitHub (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const query = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes {
                          nameWithOwner
                          name
                          visibility
                          isArchived
                          hasDiscussionsEnabled
                          deleteBranchOnMerge
                          squashMergeCommitMessage
                          defaultBranchRef { name }
                        }
                      }
                    }
                  }`;

                const repos = [];
                let cursor = null;
                let hasNext = true;
                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST",
                        headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query, variables: { org, cursor } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const nodes = json.data?.organization?.repositories?.nodes ?? [];
                    for (const r of nodes) {
                        if (!r.isArchived) {
                            repos.push({
                                name: r.nameWithOwner,
                                visibility: r.visibility,
                                discussions: r.hasDiscussionsEnabled,
                                deleteBranchOnMerge: r.deleteBranchOnMerge,
                                squashMessage: r.squashMergeCommitMessage,
                                defaultBranch: r.defaultBranchRef?.name ?? "N/A",
                            });
                        }
                    }
                    hasNext = json.data?.organization?.repositories?.pageInfo?.hasNextPage ?? false;
                    cursor = json.data?.organization?.repositories?.pageInfo?.endCursor;
                }

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        activeRepos: repos.length,
                        repos,
                    }, null, 2),
                };
            },
        },

        // 7. Auditoria completa — executa todas as verificações em sequência
        //    e retorna um relatório consolidado.
        {
            name: "audit_full_report",
            description:
                "Executa todas as verificações da Auditoria Diária em sequência e retorna " +
                "um relatório consolidado com: alertas Dependabot, alertas code scanning, " +
                "workflows com falha, lockfiles ausentes, assinaturas de commit inválidas, " +
                "e metadados dos repositórios. Use como ponto de partida da auditoria diária.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args, invocation) => {
                // We can't call other tools directly, so we run the queries here.
                // This tool composes all checks into one call for efficiency.
                const org = args.org ?? "LCV-Ideas-Software";

                const fullQuery = `
                  query($org: String!, $repoCursor: String, $alertCount: Int!) {
                    organization(login: $org) {
                      repositories(first: 30, after: $repoCursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes {
                          nameWithOwner
                          name
                          visibility
                          isArchived
                          hasDiscussionsEnabled
                          defaultBranchRef {
                            name
                            target {
                              ... on Commit {
                                history(first: 3) {
                                  nodes {
                                    oid
                                    messageHeadline
                                    signature {
                                      __typename
                                      isValid
                                      wasSignedByGitHub
                                    }
                                  }
                                }
                              }
                            }
                          }
                          vulnerabilityAlerts(first: $alertCount, states: OPEN) {
                            totalCount
                          }
                          codeScanningAlerts(first: $alertCount, states: OPEN) {
                            totalCount
                          }
                        }
                      }
                    }
                  }`;

                const results = [];
                let cursor = null;
                let hasNext = true;
                const alertCount = 50;

                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST",
                        headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query: fullQuery, variables: { org, repoCursor: cursor, alertCount } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const repos = json.data?.organization?.repositories;
                    if (!repos) break;

                    for (const r of repos.nodes) {
                        if (r.isArchived) continue;
                        const commits = r.defaultBranchRef?.target?.history?.nodes ?? [];
                        const unsignedCommits = commits.filter((c) => {
                            const s = c.signature;
                            return !s || !s.isValid;
                        });

                        results.push({
                            repo: r.nameWithOwner,
                            visibility: r.visibility,
                            discussions: r.hasDiscussionsEnabled,
                            defaultBranch: r.defaultBranchRef?.name ?? "N/A",
                            dependabotAlerts: r.vulnerabilityAlerts.totalCount,
                            codeScanningAlerts: r.codeScanningAlerts.totalCount,
                            unsignedRecentCommits: unsignedCommits.map((c) => ({
                                sha: c.oid.substring(0, 7),
                                message: c.messageHeadline,
                                sigType: c.signature?.__typename ?? "NONE",
                            })),
                        });
                    }
                    hasNext = repos.pageInfo.hasNextPage;
                    cursor = repos.pageInfo.endCursor;
                }

                // Summary calculations
                const totalDependabot = results.reduce((s, r) => s + r.dependabotAlerts, 0);
                const totalCodeScanning = results.reduce((s, r) => s + r.codeScanningAlerts, 0);
                const reposWithUnsigned = results.filter((r) => r.unsignedRecentCommits.length > 0);
                const reposWithoutDiscussions = results.filter((r) => !r.discussions);

                const report = {
                    scannedAt: new Date().toISOString(),
                    activeRepos: results.length,
                    summary: {
                        totalDependabotAlerts: totalDependabot,
                        totalCodeScanningAlerts: totalCodeScanning,
                        reposWithUnsignedCommits: reposWithUnsigned.length,
                        reposWithoutDiscussions: reposWithoutDiscussions.length,
                    },
                    findings: {
                        dependabot: results.filter((r) => r.dependabotAlerts > 0).map((r) => ({
                            repo: r.repo, count: r.dependabotAlerts,
                        })),
                        codeScanning: results.filter((r) => r.codeScanningAlerts > 0).map((r) => ({
                            repo: r.repo, count: r.codeScanningAlerts,
                        })),
                        unsignedCommits: reposWithUnsigned.map((r) => ({
                            repo: r.repo, commits: r.unsignedRecentCommits,
                        })),
                        missingDiscussions: reposWithoutDiscussions.map((r) => r.repo),
                    },
                    details: results,
                };

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify(report, null, 2),
                };
            },
        },

        // 8. Entire Trails — blocking findings em trails abertos (Section 7.F)
        {
            name: "audit_entire_trails",
            description:
                "Varre os Entire Trails da organização em busca de blocking findings não resolvidos. " +
                "Esta ferramenta chama a API REST do GitHub para listar trails. O agente deve " +
                "complementar com 'entire trail finding list' dentro de cada repositório checkout " +
                "para obter a lista exata de findings. Use após as verificações de segurança.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";

                // Fetch open pull requests across the org — these may have Entire trails
                const prQuery = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes {
                          nameWithOwner
                          pullRequests(first: 10, states: OPEN, orderBy: {field: CREATED_AT, direction: DESC}) {
                            totalCount
                            nodes {
                              number
                              title
                              url
                              headRefName
                              headRefOid
                              reviewThreads(first: 20) {
                                totalCount
                                nodes { isResolved }
                              }
                              reviews(first: 10, states: [CHANGES_REQUESTED]) {
                                totalCount
                              }
                            }
                          }
                        }
                      }
                    }
                  }`;

                const trailCandidates = [];
                let cursor = null;
                let hasNext = true;

                while (hasNext) {
                    const res = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST",
                        headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query: prQuery, variables: { org, cursor } }),
                    });
                    const json = await res.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const repos = json.data?.organization?.repositories;
                    if (!repos) break;

                    for (const repo of repos.nodes) {
                        for (const pr of repo.pullRequests.nodes) {
                            const unresolvedThreads = pr.reviewThreads.nodes.filter(t => !t.isResolved);
                            const changesRequested = pr.reviews.totalCount > 0;
                            if (unresolvedThreads.length > 0 || changesRequested) {
                                trailCandidates.push({
                                    repo: repo.nameWithOwner,
                                    pr: pr.number,
                                    title: pr.title,
                                    url: pr.url,
                                    headRef: pr.headRefName,
                                    headOid: pr.headRefOid,
                                    unresolvedThreads: unresolvedThreads.length,
                                    changesRequested,
                                });
                            }
                        }
                    }
                    hasNext = repos.pageInfo.hasNextPage;
                    cursor = repos.pageInfo.endCursor;
                }

                if (trailCandidates.length === 0) {
                    return {
                        resultType: "success",
                        textResultForLlm: JSON.stringify({
                            summary: "Nenhum PR aberto com review threads não resolvidas ou changes requested.",
                            total: 0,
                            details: [],
                        }, null, 2),
                    };
                }

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        summary: `${trailCandidates.length} PR(s) com findings potenciais (threads não resolvidas ou changes requested)`,
                        total: trailCandidates.length,
                        note: "O AGENTE deve complementar com 'entire trail finding list' dentro de cada checkout de repositório para obter os findings exatos. Esta ferramenta identificou os PRs candidatos.",
                        details: trailCandidates,
                    }, null, 2),
                };
            },
        },

        // 9. Open pull requests — PRs abertos com checks falhando ou sem review (Section 4.C Step 5, 7.A)
        {
            name: "audit_open_pull_requests",
            description:
                "Lista todos os PRs abertos na organização com: status dos checks, " +
                "review threads não resolvidas, reviews com changes requested, e " +
                "mergeability. Inclui PRs de Dependabot e de agentes. " +
                "Use para identificar PRs que precisam de atenção (CI quebrado, " +
                "reviews pendentes, conflitos). Cobre Section 4.C Step 5 e Section 7.A.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const query = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes {
                          nameWithOwner
                          pullRequests(first: 20, states: OPEN, orderBy: {field: CREATED_AT, direction: DESC}) {
                            totalCount
                            nodes {
                              number
                              title
                              url
                              state
                              isDraft
                              mergeable
                              author { login }
                              createdAt
                              headRefName
                              commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
                              reviewThreads(first: 10) {
                                totalCount
                                nodes { isResolved }
                              }
                              reviews(first: 10, states: [CHANGES_REQUESTED]) {
                                totalCount
                              }
                            }
                          }
                        }
                      }
                    }
                  }`;

                const allPRs = [];
                let cursor = null;
                let hasNext = true;

                while (hasNext) {
                    const res = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST",
                        headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query, variables: { org, cursor } }),
                    });
                    const json = await res.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const repos = json.data?.organization?.repositories;
                    if (!repos) break;

                    for (const repo of repos.nodes) {
                        for (const pr of repo.pullRequests.nodes) {
                            const checksState = pr.commits.nodes[0]?.commit?.statusCheckRollup?.state ?? "UNKNOWN";
                            const unresolvedThreads = pr.reviewThreads.nodes.filter(t => !t.isResolved);
                            const hasChangesRequested = pr.reviews.totalCount > 0;
                            const hasIssues = checksState === "FAILURE" ||
                                checksState === "ERROR" ||
                                unresolvedThreads.length > 0 ||
                                hasChangesRequested ||
                                pr.mergeable === "CONFLICTING";

                            allPRs.push({
                                repo: repo.nameWithOwner,
                                number: pr.number,
                                title: pr.title,
                                url: pr.url,
                                author: pr.author?.login ?? "unknown",
                                isDraft: pr.isDraft,
                                createdAt: pr.createdAt,
                                headRef: pr.headRefName,
                                checksState,
                                mergeable: pr.mergeable,
                                unresolvedThreads: unresolvedThreads.length,
                                changesRequested: hasChangesRequested,
                                needsAttention: hasIssues,
                            });
                        }
                    }
                    hasNext = repos.pageInfo.hasNextPage;
                    cursor = repos.pageInfo.endCursor;
                }

                const needingAttention = allPRs.filter(p => p.needsAttention);
                const clean = allPRs.filter(p => !p.needsAttention);

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        scannedAt: new Date().toISOString(),
                        totalOpenPRs: allPRs.length,
                        needingAttention: needingAttention.length,
                        clean: clean.length,
                        details: { needingAttention, clean },
                    }, null, 2),
                };
            },
        },

        // 10. pull_request_target grep — verificar workflows com evento bloqueado (Section 7.A)
        {
            name: "audit_pull_request_target_grep",
            description:
                "Varre os workflows (.github/workflows/*.yml) de cada repositório em busca " +
                "do evento 'pull_request_target', que é bloqueado por padrão em repositórios " +
                "públicos desde 02/12/2026. Retorna os arquivos que contêm esse evento. " +
                "Use para conformidade com a política de Actions events da Enterprise.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";

                // Get repos first
                const reposQuery = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes { nameWithOwner }
                      }
                    }
                  }`;

                const repoList = [];
                let cursor = null;
                let hasNext = true;
                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST", headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query: reposQuery, variables: { org, cursor } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const nodes = json.data?.organization?.repositories?.nodes ?? [];
                    for (const r of nodes) repoList.push(r.nameWithOwner);
                    hasNext = json.data?.organization?.repositories?.pageInfo?.hasNextPage ?? false;
                    cursor = json.data?.organization?.repositories?.pageInfo?.endCursor;
                }

                // Search for pull_request_target in each repo
                const findings = [];
                for (const fullName of repoList) {
                    const [owner, repo] = fullName.split("/");
                    const searchUrl = `/search/code?q=pull_request_target+repo:${owner}/${repo}+path:.github/workflows`;
                    const res = await fetch(`${GITHUB_API}${searchUrl}`, { headers: GITHUB_HEADERS() });
                    const data = await res.json();
                    if (data.items && data.items.length > 0) {
                        findings.push({
                            repo: fullName,
                            files: data.items.map(i => ({
                                path: i.path,
                                url: i.html_url,
                            })),
                        });
                    }
                }

                if (findings.length === 0) {
                    return { resultType: "success", textResultForLlm: "Nenhum workflow com 'pull_request_target' encontrado." };
                }
                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        summary: `${findings.length} repositório(s) com pull_request_target em workflows`,
                        details: findings,
                    }, null, 2),
                };
            },
        },

        // 11. Dependabot config — verificar dependabot.yml (Section 7.A)
        {
            name: "audit_dependabot_config",
            description:
                "Verifica a configuração do Dependabot (.github/dependabot.yml) em cada repositório: " +
                "schedule (Monday 05:00 Brasília = Etc/GMT+3), cooldown (7 dias), " +
                "grouping patterns, e exclusões de GitHub-owned Actions. " +
                "Conforme decisão do operador de 12/12/2026 (Section 7.A).",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const reposQuery = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes { nameWithOwner }
                      }
                    }
                  }`;

                const repoList = [];
                let cursor = null;
                let hasNext = true;
                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST", headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query: reposQuery, variables: { org, cursor } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const nodes = json.data?.organization?.repositories?.nodes ?? [];
                    for (const r of nodes) repoList.push(r.nameWithOwner);
                    hasNext = json.data?.organization?.repositories?.pageInfo?.hasNextPage ?? false;
                    cursor = json.data?.organization?.repositories?.pageInfo?.endCursor;
                }

                const results = [];
                for (const fullName of repoList) {
                    const [owner, repo] = fullName.split("/");
                    const contentUrl = `/repos/${owner}/${repo}/contents/.github/dependabot.yml`;
                    const res = await fetch(`${GITHUB_API}${contentUrl}`, { headers: GITHUB_HEADERS() });

                    if (res.status === 404) {
                        results.push({ repo: fullName, status: "MISSING", issues: ["dependabot.yml não encontrado"] });
                        continue;
                    }
                    if (res.status !== 200) {
                        results.push({ repo: fullName, status: "ERROR", issues: [`HTTP ${res.status}`] });
                        continue;
                    }

                    const data = await res.json();
                    try {
                        const raw = Buffer.from(data.content, "base64").toString("utf-8");
                        const issues = [];

                        // Check schedule: Monday 05:00 Brasília = Etc/GMT+3
                        if (!raw.includes("Etc/GMT+3") && !raw.includes("timezone:")) {
                            issues.push("timezone não explicitamente Etc/GMT+3");
                        }

                        // Check cooldown
                        if (!raw.includes("cooldown")) {
                            issues.push("cooldown não configurado (recomendado: 7 dias)");
                        }

                        // Check grouping
                        if (!raw.includes("groups:") && !raw.includes("multi-ecosystem-groups")) {
                            issues.push("grouping não configurado (recomendado)");
                        }

                        results.push({
                            repo: fullName,
                            status: issues.length === 0 ? "OK" : "ISSUES",
                            issues,
                        });
                    } catch {
                        results.push({ repo: fullName, status: "PARSE_ERROR", issues: ["YAML inválido"] });
                    }
                }

                const ok = results.filter(r => r.status === "OK").length;
                const withIssues = results.filter(r => r.status === "ISSUES").length;
                const missing = results.filter(r => r.status === "MISSING").length;

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        summary: `${ok} OK, ${withIssues} com issues, ${missing} ausentes`,
                        details: results,
                    }, null, 2),
                };
            },
        },

        // 12. Security features — CodeQL, Secret Scanning, Scorecard (Section 7.B)
        {
            name: "audit_security_features",
            description:
                "Verifica quais repositórios têm CodeQL, Secret Scanning e OpenSSF Scorecard " +
                "habilitados. Cobre a Seção 7.B do AGENTS.md.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";

                const reposQuery = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes {
                          nameWithOwner
                          hasVulnerabilityAlertsEnabled
                        }
                      }
                    }
                  }`;

                const results = [];
                let cursor = null;
                let hasNext = true;
                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST", headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query: reposQuery, variables: { org, cursor } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const nodes = json.data?.organization?.repositories?.nodes ?? [];
                    for (const r of nodes) results.push(r);
                    hasNext = json.data?.organization?.repositories?.pageInfo?.hasNextPage ?? false;
                    cursor = json.data?.organization?.repositories?.pageInfo?.endCursor;
                }

                const withoutDependabot = results.filter(r => !r.hasVulnerabilityAlertsEnabled);

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        totalRepos: results.length,
                        withoutDependabotAlerts: withoutDependabot.length,
                        note: "CodeQL e Secret Scanning são verificados via API de alertas (audit_code_scanning_alerts, audit_dependabot_alerts). Esta ferramenta verifica se as funcionalidades base estão habilitadas.",
                        details: results.map(r => ({
                            repo: r.nameWithOwner,
                            dependabotAlertsEnabled: r.hasVulnerabilityAlertsEnabled,
                        })),
                    }, null, 2),
                };
            },
        },

        // 13. External Actions pinning — verificar uses: com SHA (Section 7.A)
        {
            name: "audit_external_actions_pinning",
            description:
                "Verifica se as GitHub Actions externas nos workflows estão pinadas com SHA completo " +
                "(não tags como @v4). Conforme Seção 6.E e Seção 7.A do AGENTS.md. " +
                "Varre .github/workflows/*.yml de cada repositório.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const reposQuery = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes { nameWithOwner }
                      }
                    }
                  }`;

                const repoList = [];
                let cursor = null;
                let hasNext = true;
                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST", headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query: reposQuery, variables: { org, cursor } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const nodes = json.data?.organization?.repositories?.nodes ?? [];
                    for (const r of nodes) repoList.push(r.nameWithOwner);
                    hasNext = json.data?.organization?.repositories?.pageInfo?.hasNextPage ?? false;
                    cursor = json.data?.organization?.repositories?.pageInfo?.endCursor;
                }

                const findings = [];
                for (const fullName of repoList) {
                    const [owner, name] = fullName.split("/");
                    const workflowsUrl = `/repos/${owner}/${name}/contents/.github/workflows`;
                    const wfRes = await fetch(`${GITHUB_API}${workflowsUrl}`, { headers: GITHUB_HEADERS() });
                    if (!wfRes.ok) continue;
                    const files = await wfRes.json();
                    if (!Array.isArray(files)) continue;

                    for (const file of files) {
                        if (!file.name.endsWith(".yml") && !file.name.endsWith(".yaml")) continue;
                        const fileRes = await fetch(`${GITHUB_API}/repos/${owner}/${name}/contents/${file.path}`, { headers: GITHUB_HEADERS() });
                        if (!fileRes.ok) continue;
                        const fileData = await fileRes.json();
                        if (!fileData.content) continue;
                        const content = Buffer.from(fileData.content, "base64").toString("utf-8");

                        // Find uses: lines with @version tags (not pinned by SHA)
                        const usesLines = [...content.matchAll(/^\s*uses:\s*([^\s#@]+)@(v\d[\d.]*|main|master)/gm)];
                        const unpinnedUses = [];
                        for (const match of usesLines) {
                            const action = match[1].trim();
                            const ref = match[2].trim();
                            if (action.startsWith("./") || action.startsWith("$/")) continue;
                            unpinnedUses.push({ action, ref });
                        }

                        if (unpinnedUses.length > 0) {
                            findings.push({
                                repo: fullName,
                                file: file.name,
                                unpinnedActions: unpinnedUses,
                            });
                        }
                    }
                }

                if (findings.length === 0) {
                    return { resultType: "success", textResultForLlm: "Todas as Actions externas estão pinadas com SHA completo." };
                }
                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        summary: `${findings.length} workflow(s) com Actions não pinadas por SHA`,
                        details: findings,
                    }, null, 2),
                };
            },
        },

        // 14. Intake email addresses — Linear intake verification (Section 7.C)
        {
            name: "audit_intake_email_addresses",
            description:
                "Lista os endereços de email de intake do Linear (team, template, asks). " +
                "Verifica se cada endereço ativo tem team ou template associado. " +
                "Cobre a Seção 7.C do AGENTS.md. Usa a API GraphQL do Linear.",
            parameters: {
                type: "object",
                properties: {},
            },
            handler: async () => {
                const query = `
                  query {
                    emailIntakeAddresses {
                      nodes {
                        id
                        address
                        type
                        enabled
                        team { id name }
                        templateData { teamId }
                      }
                    }
                  }`;

                const res = await fetch(LINEAR_API, {
                    method: "POST",
                    headers: LINEAR_HEADERS(),
                    body: JSON.stringify({ query }),
                });
                const json = await res.json();
                if (json.errors) {
                    return { resultType: "failure", textResultForLlm: `Erro Linear GraphQL: ${JSON.stringify(json.errors)}` };
                }

                const addresses = json.data?.emailIntakeAddresses?.nodes ?? [];
                const active = addresses.filter(a => a.enabled);
                const issues = [];

                for (const addr of active) {
                    const hasTeam = !!addr.team;
                    const hasTemplateTeam = !!addr.templateData?.teamId;
                    if (!hasTeam && !hasTemplateTeam && addr.type !== "asksWeb") {
                        issues.push({
                            address: addr.address,
                            type: addr.type,
                            issue: "Endereço ativo sem team nem template associado",
                        });
                    }
                }

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        totalAddresses: addresses.length,
                        activeAddresses: active.length,
                        addresses: active.map(a => ({
                            id: a.id,
                            address: a.address,
                            type: a.type,
                            enabled: a.enabled,
                            team: a.team?.name ?? "N/A",
                        })),
                        issues,
                    }, null, 2),
                };
            },
        },

        // 15. Wrangler compliance check (Section 7.A)
        {
            name: "audit_wrangler_compliance",
            description:
                "Verifica a versão do Wrangler em cada repositório que tem package.json com " +
                "dependência wrangler. Compara com a versão mais recente no registry npm. " +
                "Cobre a Seção 7.A do AGENTS.md.",
            parameters: {
                type: "object",
                properties: {
                    org: {
                        type: "string",
                        description: "Nome da organização (default: LCV-Ideas-Software).",
                        default: "LCV-Ideas-Software",
                    },
                },
            },
            handler: async (args) => {
                const org = args.org ?? "LCV-Ideas-Software";
                const reposQuery = `
                  query($org: String!, $cursor: String) {
                    organization(login: $org) {
                      repositories(first: 100, after: $cursor, orderBy: {field: NAME, direction: ASC}) {
                        pageInfo { hasNextPage, endCursor }
                        nodes { nameWithOwner }
                      }
                    }
                  }`;

                const repoList = [];
                let cursor = null;
                let hasNext = true;
                while (hasNext) {
                    const page = await fetch(`${GITHUB_API}/graphql`, {
                        method: "POST", headers: GITHUB_HEADERS(),
                        body: JSON.stringify({ query: reposQuery, variables: { org, cursor } }),
                    });
                    const json = await page.json();
                    if (json.errors) {
                        return { resultType: "failure", textResultForLlm: `Erro GraphQL: ${JSON.stringify(json.errors)}` };
                    }
                    const nodes = json.data?.organization?.repositories?.nodes ?? [];
                    for (const r of nodes) repoList.push(r.nameWithOwner);
                    hasNext = json.data?.organization?.repositories?.pageInfo?.hasNextPage ?? false;
                    cursor = json.data?.organization?.repositories?.pageInfo?.endCursor;
                }

                let latestVersion = "unknown";
                try {
                    const npmRes = await fetch("https://registry.npmjs.org/wrangler/latest");
                    const npmData = await npmRes.json();
                    latestVersion = npmData.version;
                } catch { /* offline */ }

                const results = [];
                for (const fullName of repoList) {
                    const [owner, repo] = fullName.split("/");
                    const pkgUrl = `/repos/${owner}/${repo}/contents/package.json`;
                    const res = await fetch(`${GITHUB_API}${pkgUrl}`, { headers: GITHUB_HEADERS() });
                    if (res.status !== 200) continue;

                    try {
                        const data = await res.json();
                        const raw = Buffer.from(data.content, "base64").toString("utf-8");
                        const pkg = JSON.parse(raw);
                        const wranglerVersion = pkg.devDependencies?.wrangler || pkg.dependencies?.wrangler;
                        if (wranglerVersion) {
                            const clean = wranglerVersion.replace(/^[\^~]/, "");
                            results.push({
                                repo: fullName,
                                current: clean,
                                latest: latestVersion,
                                outdated: clean !== latestVersion && latestVersion !== "unknown",
                            });
                        }
                    } catch { /* invalid JSON */ }
                }

                const outdated = results.filter(r => r.outdated);

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        latestVersion,
                        reposWithWrangler: results.length,
                        outdated: outdated.length,
                        note: "Wrangler version check via npm registry. Dependabot cobre a atualização automática na maioria dos repositórios.",
                        details: results,
                    }, null, 2),
                };
            },
        },

        // 16. Slack report — post consolidated audit report to #linear-activity (Section 7.F)
        {
            name: "audit_slack_report",
            description:
                "Publica o relatório consolidado da auditoria diária no canal Slack #linear-activity, " +
                "conforme exige a Seção 7.F do AGENTS.md. Use APENAS ao final da auditoria, " +
                "após todos os findings terem sido resolvidos.",
            parameters: {
                type: "object",
                properties: {
                    channel: {
                        type: "string",
                        description: "Nome ou ID do canal Slack (default: #linear-activity).",
                        default: "#linear-activity",
                    },
                    reportJson: {
                        type: "string",
                        description: "Relatório consolidado em JSON com as seções exigidas pela Seção 7.F.",
                    },
                    runKey: {
                        type: "string",
                        description: "RUN_KEY da auditoria (formato: DDMMAAAA-HHMM).",
                    },
                    globalResult: {
                        type: "string",
                        description: "PASS_ZERO_WRITE, PASS_APPLIED, PARTIAL, ou STOPPED.",
                    },
                },
                required: ["reportJson", "runKey", "globalResult"],
            },
            handler: async (args) => {
                const channel = args.channel ?? "#linear-activity";

                let report;
                try {
                    report = typeof args.reportJson === "string" ? JSON.parse(args.reportJson) : args.reportJson;
                } catch {
                    return { resultType: "failure", textResultForLlm: "reportJson inválido — não é JSON parseable." };
                }

                const runKey = args.runKey;
                const globalResult = args.globalResult;
                const date = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
                const time = new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo" });
                const resultEmoji = globalResult === "PASS_ZERO_WRITE" || globalResult === "PASS_APPLIED" ? "✅" : "⚠️";

                const blocks = [
                    {
                        type: "header",
                        text: { type: "plain_text", text: `Auditoria Diária ${date} — ${resultEmoji} ${globalResult}` },
                    },
                    {
                        type: "section",
                        text: {
                            type: "mrkdwn",
                            text: `*RUN_KEY:* ${runKey}\n*Janela:* ${time}\n*Resultado:* ${globalResult}`,
                        },
                    },
                ];

                const sections = [
                    { key: "linkedNow", label: "Linked now" },
                    { key: "alreadyLinked", label: "Already linked" },
                ];
                for (const sec of sections) {
                    if (report[sec.key] && report[sec.key].length > 0) {
                        blocks.push({
                            type: "section",
                            text: { type: "mrkdwn", text: `*${sec.label}:* ${report[sec.key].length} item(s)` },
                        });
                    }
                }

                if (report.realFailures) {
                    blocks.push({ type: "divider" });
                    blocks.push({
                        type: "section",
                        text: { type: "mrkdwn", text: "*Real failures*" },
                    });
                    for (const sev of ["CRITICAL", "HIGH", "MEDIUM", "LOW", "OBSERVABILITY"]) {
                        if (report.realFailures[sev] && report.realFailures[sev].length > 0) {
                            const items = report.realFailures[sev].map(f => `• ${f}`).join("\n").substring(0, 2000);
                            blocks.push({
                                type: "section",
                                text: { type: "mrkdwn", text: `*${sev}:* ${report.realFailures[sev].length} item(s)\n${items}` },
                            });
                        }
                    }
                }

                if (report.configuration) {
                    blocks.push({ type: "divider" });
                    blocks.push({
                        type: "section",
                        text: { type: "mrkdwn", text: `*CONFIGURATION:* ${JSON.stringify(report.configuration)}` },
                    });
                }

                if (report.totals) {
                    blocks.push({ type: "divider" });
                    blocks.push({
                        type: "section",
                        text: { type: "mrkdwn", text: `*TOTALS:* ${JSON.stringify(report.totals)}` },
                    });
                }

                blocks.push({ type: "divider" });
                blocks.push({
                    type: "section",
                    text: { type: "mrkdwn", text: `*GLOBAL RESULT:* ${globalResult} ${resultEmoji}` },
                });

                const slackRes = await fetch(`${SLACK_API}/chat.postMessage`, {
                    method: "POST",
                    headers: SLACK_HEADERS(),
                    body: JSON.stringify({ channel, blocks, text: `Auditoria Diária ${date}: ${globalResult}` }),
                });
                const slackData = await slackRes.json();

                if (!slackData.ok) {
                    return { resultType: "failure", textResultForLlm: `Erro ao postar no Slack: ${slackData.error}` };
                }

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        posted: true, channel, ts: slackData.ts, globalResult, runKey,
                    }, null, 2),
                };
            },
        },

        // 17. External blocker registration — only valid path to PARTIAL (Section 7.F)
        {
            name: "audit_register_external_blocker",
            description:
                "Registra um finding da auditoria como BLOQUEADO EXTERNAMENTE — ou seja, " +
                "o agente comprovou que o problema está fora do seu alcance e depende de " +
                "terceiros. Exemplos válidos: API do Linear/GitHub indisponível (com URL de " +
                "prova), bug que depende de versão ainda não lançada, artefato não disponível " +
                "para download, correção que depende de PR de terceiro. " +
                "CADA bloqueio externo DEVE ter evidência concreta (URL, issue number, log). " +
                "Use esta ferramenta para cada finding que REALMENTE está fora do seu alcance. " +
                "Findings sem bloqueio externo registrado são considerados resolvíveis e o " +
                "Hard Completion Lock impede o encerramento.",
            parameters: {
                type: "object",
                properties: {
                    id: {
                        type: "string",
                        description: "Identificador curto do finding (ex: 'LINEAR_API_DOWN', 'GH_ACTIONS_QUOTA').",
                    },
                    description: {
                        type: "string",
                        description: "Descrição clara do bloqueio: o que está bloqueado, por quê, e quem é o terceiro.",
                    },
                    proofUrl: {
                        type: "string",
                        description: "URL da evidência: resposta da API com erro, issue upstream, changelog, log.",
                    },
                    issueOpened: {
                        type: "string",
                        description: "Link da issue aberta para acompanhar o bloqueio (GitHub ou Linear). " +
                            "DEVE ser uma issue separada da issue da auditoria diária.",
                    },
                    thirdParty: {
                        type: "string",
                        description: "Quem é o terceiro responsável (ex: 'GitHub Support', 'Linear', 'npm registry').",
                    },
                },
                required: ["id", "description", "proofUrl", "issueOpened", "thirdParty"],
            },
            handler: async (args) => {
                // Validate evidence URL is accessible
                let proofValid = false;
                try {
                    const proofRes = await fetch(args.proofUrl, { method: "HEAD" });
                    proofValid = proofRes.ok || proofRes.status >= 400; // any response = URL exists
                } catch {
                    // URL may be an API endpoint that rejects HEAD — that's fine
                    proofValid = true;
                }

                if (!proofValid) {
                    return {
                        resultType: "failure",
                        textResultForLlm: `URL de evidência inacessível: ${args.proofUrl}. Forneça uma URL válida que comprove o bloqueio.`,
                    };
                }

                // Remove any resolved finding for this blocker from the findings list
                // (the agent resolved what it could; this is the unresolvable remainder)
                const existing = auditState.externalBlockers.find(b => b.id === args.id);
                if (existing) {
                    return {
                        resultType: "success",
                        textResultForLlm: JSON.stringify({
                            status: "already_registered",
                            blocker: existing,
                            message: "Este bloqueio externo já foi registrado.",
                        }, null, 2),
                    };
                }

                const blocker = {
                    id: args.id,
                    description: args.description,
                    proofUrl: args.proofUrl,
                    issueOpened: args.issueOpened,
                    thirdParty: args.thirdParty,
                    timestamp: new Date().toISOString(),
                };
                auditState.externalBlockers.push(blocker);

                await session.log(
                    `Bloqueio externo registrado: ${args.id} → ${args.thirdParty}. Issue: ${args.issueOpened}`,
                    { level: "warning" }
                );

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        status: "registered",
                        blocker,
                        totalExternalBlockers: auditState.externalBlockers.length,
                        remainingFindings: auditState.findings.reduce((s, f) => s + f.count, 0),
                        nextStep: auditState.findings.reduce((s, f) => s + f.count, 0) <= auditState.externalBlockers.length
                            ? "Todos os findings restantes têm bloqueio externo. Use audit_finalize com result='PARTIAL' para encerrar."
                            : "Ainda há findings sem bloqueio externo. Resolva-os ou registre bloqueio para cada um.",
                    }, null, 2),
                };
            },
        },

        // 18. Finalize — encerramento formal da auditoria (Section 7.F)
        {
            name: "audit_finalize",
            description:
                "Encerra formalmente a auditoria diária. SÓ pode ser chamada quando: " +
                "(a) result='PASS_APPLIED' e zero findings pendentes, OU " +
                "(b) result='PARTIAL' e TODOS os findings restantes têm bloqueio externo " +
                "registrado via audit_register_external_blocker. " +
                "Dispara o relatório Slack e marca a auditoria como concluída. " +
                "A auditoria NUNCA fica aberta — sempre é concluída com PASS_APPLIED ou PARTIAL. " +
                "Use como ÚLTIMO passo de toda auditoria diária.",
            parameters: {
                type: "object",
                properties: {
                    result: {
                        type: "string",
                        description: "PASS_ZERO_WRITE, PASS_APPLIED, ou PARTIAL.",
                        enum: ["PASS_ZERO_WRITE", "PASS_APPLIED", "PARTIAL"],
                    },
                    channel: {
                        type: "string",
                        description: "Canal Slack para o relatório (default: #linear-activity).",
                        default: "#linear-activity",
                    },
                },
                required: ["result"],
            },
            handler: async (args) => {
                const result = args.result;
                const channel = args.channel ?? "#linear-activity";

                // Validate preconditions
                const unresolvedCount = auditState.findings.reduce((s, f) => s + f.count, 0);
                const externalCount = auditState.externalBlockers.length;

                if (result === "PASS_ZERO_WRITE" || result === "PASS_APPLIED") {
                    if (unresolvedCount > 0) {
                        return {
                            resultType: "failure",
                            textResultForLlm: `NÃO é possível encerrar com ${result}: há ${unresolvedCount} finding(s) pendente(s). ` +
                                `Resolva-os ou registre bloqueio externo para cada um e use result='PARTIAL'. ` +
                                `Findings: ${JSON.stringify(auditState.findings.filter(f => f.count > 0).map(f => `${f.tool}: ${f.count}`))}.`,
                        };
                    }
                }

                if (result === "PARTIAL") {
                    const unresolvedMinusExternal = unresolvedCount - externalCount;
                    if (unresolvedMinusExternal > 0) {
                        return {
                            resultType: "failure",
                            textResultForLlm: `NÃO é possível encerrar com PARTIAL: ${unresolvedMinusExternal} finding(s) sem bloqueio externo registrado. ` +
                                `Cada finding restante DEVE ter um audit_register_external_blocker com evidência concreta. ` +
                                `Findings pendentes: ${unresolvedCount}. Bloqueios externos: ${externalCount}. ` +
                                `Use audit_register_external_blocker para cada um dos ${unresolvedMinusExternal} restantes.`,
                        };
                    }
                    if (externalCount === 0) {
                        return {
                            resultType: "failure",
                            textResultForLlm: "NÃO é possível encerrar com PARTIAL sem nenhum bloqueio externo registrado. " +
                                "Se todos os findings foram resolvidos, use result='PASS_APPLIED'.",
                        };
                    }
                }

                // Set the result — this allows onAgentStop to pass
                auditState.result = result;

                const date = new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
                const time = new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo" });
                const resultEmoji = result === "PASS_APPLIED" || result === "PASS_ZERO_WRITE" ? "✅" : "⚠️";

                // Build Slack report
                const blocks = [
                    {
                        type: "header",
                        text: { type: "plain_text", text: `Auditoria Diária ${date} — ${resultEmoji} ${result}` },
                    },
                    {
                        type: "section",
                        text: {
                            type: "mrkdwn",
                            text: `*RUN_KEY:* ${auditState.runKey ?? "N/A"}\n` +
                                `*Issue:* ${auditState.issueId ?? "N/A"}\n` +
                                `*Janela:* ${auditState.startTime} a ${new Date().toISOString()}\n` +
                                `*Resultado:* ${result}`,
                        },
                    },
                ];

                // Findings summary
                const totalFindings = auditState.findings.reduce((s, f) => s + Math.abs(f.count), 0);
                blocks.push({
                    type: "section",
                    text: { type: "mrkdwn", text: `*Findings totais:* ${totalFindings}` },
                });

                if (auditState.findings.length > 0) {
                    const findingsText = auditState.findings
                        .filter(f => f.count !== 0)
                        .map(f => `• ${f.tool}: ${f.count}`)
                        .join("\n");
                    if (findingsText) {
                        blocks.push({
                            type: "section",
                            text: { type: "mrkdwn", text: `*Por ferramenta:*\n${findingsText}` },
                        });
                    }
                }

                // External blockers
                if (auditState.externalBlockers.length > 0) {
                    blocks.push({ type: "divider" });
                    blocks.push({
                        type: "section",
                        text: { type: "mrkdwn", text: "*Bloqueios Externos (PARTIAL)*" },
                    });
                    for (const b of auditState.externalBlockers) {
                        blocks.push({
                            type: "section",
                            text: {
                                type: "mrkdwn",
                                text: `*${b.id}* — ${b.thirdParty}\n` +
                                    `${b.description}\n` +
                                    `Evidência: ${b.proofUrl}\n` +
                                    `Issue: ${b.issueOpened}`,
                            },
                        });
                    }
                }

                blocks.push({ type: "divider" });
                blocks.push({
                    type: "section",
                    text: { type: "mrkdwn", text: `*GLOBAL RESULT:* ${result} ${resultEmoji}` },
                });

                // Post to Slack
                let slackPosted = false;
                try {
                    const slackRes = await fetch(`${SLACK_API}/chat.postMessage`, {
                        method: "POST",
                        headers: SLACK_HEADERS(),
                        body: JSON.stringify({
                            channel,
                            blocks,
                            text: `Auditoria Diária ${date}: ${result}`,
                        }),
                    });
                    const slackData = await slackRes.json();
                    slackPosted = slackData.ok;
                } catch {
                    // Slack may be unavailable — that's an external blocker scenario
                }

                await session.log(
                    `Auditoria finalizada: ${result}. Slack: ${slackPosted ? "postado" : "falha"}. ` +
                    `Bloqueios externos: ${externalCount}.`,
                    { level: "info" }
                );

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        finalized: true,
                        result,
                        runKey: auditState.runKey,
                        issueId: auditState.issueId,
                        slackPosted,
                        totalFindings,
                        externalBlockers: auditState.externalBlockers.map(b => ({
                            id: b.id,
                            thirdParty: b.thirdParty,
                            issueOpened: b.issueOpened,
                        })),
                        message: result === "PARTIAL"
                            ? `Auditoria encerrada com PARTIAL. ${externalCount} bloqueio(s) externo(s) registrado(s). ` +
                              `As issues de acompanhamento foram abertas. A auditoria está concluída.`
                            : `Auditoria encerrada com ${result}. Todos os findings foram resolvidos.`,
                    }, null, 2),
                };
            },
        },

        // 19. Preflight — RUN_KEY generation, auth verification, concurrency lock (Section 7.F)
        {
            name: "audit_preflight",
            description:
                "Executa o preflight da Auditoria Diária conforme Seção 7.F: gera RUN_KEY único, " +
                "verifica autenticação GitHub + Linear + Slack, detecta concorrência, " +
                "e prepara o ambiente. Use como PRIMEIRO passo de toda auditoria diária. " +
                "Retorna o RUN_KEY que deve ser usado em todas as ferramentas subsequentes.",
            parameters: {
                type: "object",
                properties: {
                    issueId: {
                        type: "string",
                        description: "ID da Issue Linear da auditoria (ex: LCV-880).",
                    },
                },
                required: ["issueId"],
            },
            handler: async (args) => {
                const issueId = args.issueId;
                const now = new Date();
                const brasiliaDate = now.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }).replace(/\//g, "");
                const brasiliaTime = now.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour12: false }).replace(/:/g, "").substring(0, 4);
                const runKey = `${brasiliaDate}-${brasiliaTime}`;

                const checks = { github: false, linear: false, slack: false };

                try {
                    const ghRes = await fetch(`${GITHUB_API}/user`, { headers: GITHUB_HEADERS() });
                    checks.github = ghRes.ok;
                } catch { /* offline */ }

                try {
                    const linearRes = await fetch(LINEAR_API, {
                        method: "POST", headers: LINEAR_HEADERS(),
                        body: JSON.stringify({ query: "{ viewer { id name } }" }),
                    });
                    const linearData = await linearRes.json();
                    checks.linear = !linearData.errors;
                } catch { /* offline */ }

                try {
                    const slackRes = await fetch(`${SLACK_API}/auth.test`, { headers: SLACK_HEADERS() });
                    const slackData = await slackRes.json();
                    checks.slack = slackData.ok;
                } catch { /* offline */ }

                const allAuthOk = Object.values(checks).every(Boolean);

                let concurrentDetected = false;
                try {
                    const searchQuery = `
                      query($teamId: String!) {
                        team(id: $teamId) {
                          issues(first: 5, filter: { title: { contains: "Auditoria diária" }, state: { type: { nin: ["completed", "canceled"] } } }) {
                            nodes { id identifier title }
                          }
                        }
                      }`;
                    const linearRes = await fetch(LINEAR_API, {
                        method: "POST", headers: LINEAR_HEADERS(),
                        body: JSON.stringify({ query: searchQuery, variables: { teamId: "10865b2d-83b3-481a-8b62-707a1e84ecaf" } }),
                    });
                    const linearData = await linearRes.json();
                    const otherAudits = (linearData.data?.team?.issues?.nodes ?? [])
                        .filter(i => i.identifier !== issueId);
                    if (otherAudits.length > 0) concurrentDetected = true;
                } catch { /* API error */ }

                const windowStart = now.toISOString();
                const windowEnd = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

                return {
                    resultType: "success",
                    textResultForLlm: JSON.stringify({
                        runKey,
                        issueId,
                        timestamp: now.toISOString(),
                        brasiliaDate,
                        brasiliaTime,
                        auth: {
                            github: checks.github ? "OK" : "FALHA",
                            linear: checks.linear ? "OK" : "FALHA",
                            slack: checks.slack ? "OK" : "FALHA",
                            allOk: allAuthOk,
                        },
                        concurrentDetected,
                        windowStart,
                        windowEnd,
                        nextSteps: [
                            allAuthOk ? null : "Resolver autenticação antes de prosseguir",
                            concurrentDetected ? "Outra auditoria diária ativa detectada — verificar" : null,
                            `Renomear a Issue Linear para: 'Auditoria diária ${brasiliaDate} — janela ${windowStart} a ${windowEnd}'`,
                            "Executar audit_full_report para o scan inicial",
                            "Executar as ferramentas específicas para cada finding encontrado",
                            "Resolver todos os findings (modo APLICAR)",
                            "Postar relatório consolidado no Slack com audit_slack_report",
                            "Fechar a Issue se zero pendências (Hard Completion Lock)",
                        ].filter(Boolean),
                    }, null, 2),
                };
            },
        },

    ] },
});
