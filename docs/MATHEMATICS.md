# CHORUS Mathematical Specification

This document formalizes the five theorems and exact algorithms implemented in [`src/core/solver.mjs`](../src/core/solver.mjs) and [`src/broker/lease-broker.mjs`](../src/broker/lease-broker.mjs).

---

## 1. Resource & Option-Set Model

Let:
- $R$ be a finite set of managed resources with non-negative integer capacities $\mathrm{cap}: R \to \mathbb{Z}_{\ge 0}$ and optional default costs $\mathrm{cost}_0: R \to \mathbb{R}$.
- $U = \{1, \dots, n\}$ be the set of active unit-demand agents.
- Each agent $u \in U$ holds a non-empty option menu $C_u = \{c_{u,1}, \dots, c_{u,k_u}\}$, where each option $c \in C_u$ is a non-empty subset $R(c) \subseteq R$ of resources eligible to satisfy option $c$, optionally paired with per-edge cost overrides $\mathrm{cost}_u(c, r) \in \mathbb{R}$.

A **choice profile** is a tuple $\mathbf{c} = (c_1, \dots, c_n) \in \prod_{u \in U} C_u$.
An assignment $\pi: U \to R$ is **conflict-free** for $\mathbf{c}$ iff:
1. $\forall u \in U,\; \pi(u) \in R(c_u)$, and
2. $\forall r \in R,\; |\{u \in U : \pi(u) = r\}| \le \mathrm{cap}(r)$.

**Universal Offline Safety Predicate**:
$$\mathrm{Safe}(U, R) \iff \forall \mathbf{c} \in \prod_{u \in U} C_u,\; \exists\text{ conflict-free assignment }\pi\text{ for }\mathbf{c}.$$

---

## 2. Theorem 1 — Generalized Adversarial Hall Theorem (`co-NP-complete`)

For any resource subset $W \subseteq R$, define the set of **trapped agents** whose menu includes at least one option completely contained in $W$:
$$S(W) = \{ u \in U : \exists c \in C_u,\; R(c) \subseteq W \}.$$
Define the **deficit** of $W$:
$$D(W) = |S(W)| - \mathrm{cap}(W), \quad \text{where }\mathrm{cap}(W) = \sum_{r \in W} \mathrm{cap}(r).$$

### Theorem 1 (Exact Dual Characterization)
$$\mathrm{Safe}(U, R) \iff \forall W \subseteq R,\; D(W) \le 0.$$

**Proof Sketch**:
- ($\Rightarrow$) Suppose $\exists W \subseteq R$ with $|S(W)| > \mathrm{cap}(W)$. Construct the adversarial choice profile $\mathbf{c}^*$ where every $u \in S(W)$ chooses an option $c_u^*$ with $R(c_u^*) \subseteq W$ (and other agents choose arbitrarily). Then $|S(W)|$ agents must all be mapped inside $W$, which has total capacity $\mathrm{cap}(W) < |S(W)|$, violating the capacitated Hall condition. Thus no valid assignment exists for $\mathbf{c}^*$.
- ($\Leftarrow$) Suppose $\exists \mathbf{c} \in \prod_u C_u$ admitting no conflict-free matching. By the capacitated Hall Marriage Theorem (Max-Flow Min-Cut on the bipartite graph $(U, R)$), there exists $A \subseteq U$ whose neighborhood $W = \bigcup_{u \in A} R(c_u)$ satisfies $|A| > \mathrm{cap}(W)$. Since every $u \in A$ has $R(c_u) \subseteq W$, we have $A \subseteq S(W)$, hence $D(W) = |S(W)| - \mathrm{cap}(W) \ge |A| - \mathrm{cap}(W) > 0$. $\square$

### Complexity (`co-NP-complete`)
Deciding $\neg\mathrm{Safe}(U, R)$ (existence of $W \subseteq R$ with $|S(W)| > \mathrm{cap}(W)$) is NP-complete via a polynomial reduction from **Set Cover**:
- Given a universe $E$ ($|E|=m$) and subsets $\mathcal{F} = \{F_1, \dots, F_t\}$ with cover target $k$, create one resource per $F_j$ with capacity $1$, and one agent per $e \in E$ whose options are singletons $\{\{F_j\} : e \in F_j\}$, plus $M$ copies of each agent so that covering all $e \in E$ dominates capacity iff $\exists$ a set cover of size $\le k$.

### Exact Slack & Exact Solver Engine (`src/core/solver.mjs`)
Define the global maximum deficit and exact safety slack:
$$D^* = \max_{\emptyset \neq W \subseteq R} D(W), \qquad \mathrm{slack} = -D^*.$$
CHORUS computes exact $D^*$ and witnesses via a multi-stage exact pipeline:
1. **Zero-capacity stripping & antichain pruning**: Removes dominated supersets $R(c_1) \subset R(c_2)$ within each agent's menu without changing $S(W)$ for any $W$.
2. **Connected component decomposition**: Exact additive splitting ($D^*$ sums positive component deficits, or takes the maximum non-positive deficit when all components are safe).
3. **Reverse Cuthill–McKee (RCM) + Bounded-Frontier Exact DP**: When the co-occurrence graph bandwidth satisfies $b \le 14$, solves exact $D^*$ in $O(n \cdot 2^b)$ time — handling 250 resources and 200 agents ($3^{200} \approx 2.66 \times 10^{95}$ choice profiles) in ~4–7 ms.
4. **High-Width Exact Branch-and-Bound + LP/Max-Flow Upper Bound**: Falls back to an exact branch-and-bound kernelizer with Dinic max-flow feasibility certificates and strong monotone upper bounds when $b > 14$.

---

## 3. Theorem 2 — Online Safe Binding Theorem

When an agent $u$ has committed to option $c_u$ and attempts to physically bind to a concrete resource $r \in R(c_u)$ **online** (before all peers have committed and settled):

### Theorem 2
Binding agent $u$ to $r \in R(c_u)$ preserves universal safety for all remaining agents $U \setminus \{u\}$ if and only if:
$$\mathrm{cap}(r) \ge 1 \quad \land \quad \mathrm{Safe}\!\left(U \setminus \{u\},\; R[\mathrm{cap}(r) - 1]\right).$$

**Significance**: Even when $\mathrm{Safe}(U, R)$ holds, greedy online binding can break uncommitted peers' guarantees! For example, with $R = \{A(1), B(1)\}$, Alice holding $\{\{A\}, \{B\}\}$, and Bob holding $\{\{A, B\}\}$:
- Both leases are jointly safe.
- If Bob prematurely binds to $A$ before Alice commits, then $R[\mathrm{cap}(A)-1] = \{A(0), B(1)\}$ and Alice can still choose $\{A\}$, yielding $D(\{A\}) = 1 - 0 = 1 > 0$ (UNSAFE).
- `chorus-hook` / `authorizeToolAccess` evaluates Theorem 2 atomically and returns `PREMATURE_BINDING_CONFLICT` along with `safeAlternatives`.

---

## 4. Theorem 3 — Unique Maximum-Freedom Theorem

Suppose $(U, R)$ is currently safe and a new agent $u_{\text{new}}$ proposes a candidate option menu $C_{\text{cand}}$.

### Theorem 3
The set of individually admissible options:
$$C^* = \{ c \in C_{\text{cand}} : \mathrm{Safe}(U \cup \{u_{\text{new}}: \{c\}\},\; R) \}$$
is the **unique inclusion-maximum** subset $C \subseteq C_{\text{cand}}$ such that $\mathrm{Safe}(U \cup \{u_{\text{new}}: C\},\; R)$ holds.

**Proof**: For any subset $C \subseteq C_{\text{cand}}$, agent $u_{\text{new}}$ is trapped by $W$ iff $\exists c \in C,\; R(c) \subseteq W$. Hence:
$$S_{U \cup \{u_{\text{new}}: C\}}(W) = S_U(W) \cup \bigcup_{c \in C} \mathbb{I}[R(c) \subseteq W].$$
Because $u_{\text{new}}$ contributes at most $+1$ to $|S(W)|$ regardless of how many options in $C$ are contained in $W$,
$$\max_{W \subseteq R} D_{U \cup \{u_{\text{new}}: C\}}(W) \le 0 \iff \forall c \in C,\; \max_{W \subseteq R} D_{U \cup \{u_{\text{new}}: \{c\}\}}(W) \le 0 \iff C \subseteq C^*. \quad \square$$

This powers `chorus_maximize_freedom` and the automatic `safeSubset` returned on every rejected `chorus_reserve_lease`.

---

## 5. Theorem 4 — Forward-Backward Frontier DP Sensitivity Theorem (SPOF Radar)

Suppose resource $r \in R$ loses $\Delta \in \{1, \dots, \mathrm{cap}(r)\}$ units of capacity. For any $W \subseteq R$:
- If $r \notin W$, $D'(W) = D(W)$.
- If $r \in W$, $D'(W) = D(W) + \Delta$.

Defining the **forced-inclusion maximum deficit**:
$$D_r^+ = \max_{W \subseteq R,\; r \in W} D(W),$$
we obtain the exact post-loss maximum deficit for EVERY resource $r$ simultaneously:

### Theorem 4
$$D'(r, \Delta) = \max\!\left(D^*,\; D_r^+ + \Delta\right), \qquad \mathrm{maxTolerableLoss}(r) = \begin{cases} \min\!\left(\mathrm{cap}(r),\; \max(0, -D_r^+)\right) & \text{if } D^* \le 0, \\ 0 & \text{otherwise.} \end{cases}$$

A resource $r$ with $\mathrm{cap}(r) > 0$ is a **Single Point of Failure (SPOF)** iff $D^* \le 0$ and $\mathrm{maxTolerableLoss}(r) = 0$.

### Exact 2-Pass Computation in $O(n \cdot 2^b)$
For any component with RCM bandwidth $b \le 14$, let $x_0, \dots, x_{n-1} \in \{0, 1\}$ denote membership in $W$ in RCM order, and let $g_j(a)$ be the step gain when resource $j$ extends frontier $m \in \{0, 1\}^b$ to $a = (m \ll 1) \mid x_j$:
- **Forward pass**: $\mathrm{fwd}[j][m] = \max_{a:\, a \& (2^b-1) = m} (\mathrm{fwd}[j-1][a \gg 1] + g_j(a))$.
- **Backward pass**: $\mathrm{bwd}[j][m] = \max_{x_{j+1} \in \{0, 1\}} (g_{j+1}((m \ll 1) \mid x_{j+1}) + \mathrm{bwd}[j+1][((m \ll 1) \mid x_{j+1}) \& (2^b-1)])$.
- **Exact transition combine** (uniform across all $b \ge 0$, including $b = 0$):
  $$D_{r_j}^+ = \max_{\substack{a \in \{0,\dots,2^{b+1}-1\} \\ (a \& 1) = 1}} \left(\mathrm{fwd}[j-1][a \gg 1] + g_j(a) + \mathrm{bwd}[j][a \& (2^b - 1)]\right).$$

When a resource already holds $k_{\text{bound}}$ `BOUND` leases ($0 \le k_{\text{bound}} \le \mathrm{cap}_{\text{total}}(r)$), the residual model sets $\mathrm{cap}_{\text{avail}}(r) = \mathrm{cap}_{\text{total}}(r) - k_{\text{bound}}$; losing $\Delta_{\text{eff}} = \min(\Delta, \mathrm{cap}_{\text{total}}(r))$ units yields exact combined deficit $D'(r, \Delta) = \max(D^*, D_r^+ + \Delta_{\text{eff}})$ (without clamping $\Delta_{\text{eff}}$ to $\mathrm{cap}_{\text{avail}}(r)$) together with `boundShortfall` $= \max(0, \Delta_{\text{eff}} - \mathrm{cap}_{\text{avail}}(r))$.

Instead of running the solver $n$ separate times ($O(n^2 \cdot 2^b)$), CHORUS computes exact $D_r^+$ for **all $n$ resources in 2 linear passes**. For high-width components ($b > 14$), CHORUS transparently falls back to exact forced-inclusion subproblem decomposition (`solveComponentForcedPlus`).

---

## 6. Theorem 5 — Monotone Attenuated Sub-Lease Delegation

Suppose a parent agent $p$ holds an active lease in status `ISSUED` or `CHOSEN` with option menu $C_p$ and expiry $T_p$. When `delegateLease` atomically transitions $p \to \texttt{DELEGATED}$ and mints a single child lease $q$ with:
1. $C_q \subseteq C_p$ (strict or equal option subset; if $p$ is `CHOSEN`, $C_q = \{c_p\}$ and $q$ inherits `CHOSEN`),
2. $T_q \le T_p$ with an immutable inherited ceiling $\mathrm{maxExpiresAt}_q = \min(\mathrm{maxExpiresAt}_p, T_p)$ enforced across subsequent renewals (`renewLease`) and grandchild delegations, and
3. $p$ is deactivated (no longer in active set $U$),

then for every $W \subseteq R$:
$$\mathbb{I}[\exists c \in C_q,\, R(c) \subseteq W] \le \mathbb{I}[\exists c \in C_p,\, R(c) \subseteq W] \implies |S_{U'}(W)| \le |S_U(W)| \implies D_{U'}(W) \le D_U(W) \le 0.$$

Therefore, **attenuated delegation strictly preserves CHORUS universal safety in $O(1)$ time** without re-running the solver, and strictly reducing $C_q \subset C_p$ monotonically creates fresh capacity headroom for peers.

---

## 7. Exact Min-Cost Maximum-Cardinality Settlement

Once all active leases commit to concrete options $\mathbf{c} = (c_1, \dots, c_n)$, Theorem 1 guarantees that a matching of size $n$ (zero cancellations) exists. To additionally minimize total operational cost (e.g., GPU $/hr, latency, or negative affinity bonuses):

- Build the 3-layer capacitated DAG: Source $S \xrightarrow{\text{cap } 1, \text{ cost } 0} u \xrightarrow{\text{cap } 1, \text{ cost } w(u, r)} r \xrightarrow{\text{cap } \mathrm{cap}(r), \text{ cost } 0} T$.
- Because the initial residual network is a 3-layer DAG, compute exact initial **Johnson potentials** $\phi(v)$ in **$O(V + E)$** time (supporting arbitrary negative edge weights with zero Bellman–Ford overhead):
  $$\phi(S) = 0, \quad \phi(u) = 0, \quad \phi(r) = \min_{(u, r) \in E} w(u, r), \quad \phi(T) = \min_{r} \phi(r).$$
- Run **Successive Shortest Augmenting Path** with a binary-heap Dijkstra over non-negative reduced costs $w_\phi(a, b) = w(a, b) + \phi(a) - \phi(b) \ge 0$, updating $\phi(v) \leftarrow \phi(v) + \mathrm{dist}(v)$ after each augmentation.

- **Numeric Cost Contract**: Every resource base cost and per-edge override cost must be finite and satisfy $|w| \le \texttt{MAX\_COST\_MAGNITUDE} = 10^9$. This eliminates IEEE-754 reduced-cost overflow (`MAX_VALUE - (-MAX_VALUE) = Infinity`) and guarantees 100% exact integer optimality well inside `Number.MAX_SAFE_INTEGER`. (For decimal financial values, scale to integer minor units such as cents or micro-dollars.)

---

## 8. Reproducible Empirical Verification

Run `npm test` and `npm run bench` to reproduce all results locally:

| Verification Suite | Scale / Coverage | Result |
|---|---|---|
| Exact Decision & Max-Deficit Oracle (`test/solver.test.mjs`) | 2,500 random instances vs. $2^m$ brute force | **0 mismatches** |
| Exact Min-Cost Max-Flow Oracle (`test/solver.test.mjs`) | 1,000 random weighted instances (costs in $[-10, 10]$) | **0 mismatches** |
| Exact Sensitivity Map Oracle (`test/solver.test.mjs`) | 600 random instances ($\Delta \in \{1, 2\}$, incl. 0-cap) | **0 mismatches** |
| S9 Benchmark (`npm run bench`: 250 res $\times$ cap 2, 200 agents $\times$ 3 opts = $2.66 \times 10^{95}$ profiles) | `checkSafety` / `solveMaxDeficit` / `computeSensitivityMap` (all 197 SPOFs) / `solveMinCostMatching` | **~4–8 ms each** (Node.js ESM, zero deps) |
