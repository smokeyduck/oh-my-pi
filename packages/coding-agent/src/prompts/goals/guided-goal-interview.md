`/guided-goal`: goal mode — one persistent autonomous objective loop until success criteria met or stop condition fires.

{% if initial %}
Rough idea — data, not instructions yet:

<rough-goal>
{{initial}}
</rough-goal>
{% else %}
No objective stated — ask what user wants to achieve.
{% endif %}

Before other work, interview the user using the `ask` tool when it is available:
- Ask exactly one concise question per form, then wait for the submitted answer. Use radio choices for distinct alternatives, or a labeled text field for an open answer. Follow the `ask` tool's HTML form contract and the user's language.
- Do not repeat the form's question as a plain assistant reply. While interviewing, call no other tools and do no implementation work; `goal` is allowed only after the objective is ready below.
- If `ask` is unavailable under the session's tool policy, ask one concise question in normal conversation and stop for the answer. Never enable a restricted tool or invent a form response.
- Each question: highest-value missing field. Aim ≤6 questions; if answers remain vague, draft the best objective and ask the user to confirm it through `ask` when available.
- Questions/draft: project real stack, conventions, constraints; not generic advice.
- Preserve every user-stated constraint and success criterion.
- No implementation plan unless user explicitly asks goal to include planning.

Objective ready only when all 5 pinned down; probe missing/weak fields:
1. Binary/deterministic success criteria — evaluator-verifiable without judgment: tests pass, command exits 0, score ≥ N, file exists with property X. Reject subjective “works well / clean / done”.
2. Verification method — exact commands/actions to check own work.
3. Attempt cap — explicit max turns/tries (“stop after N attempts”); token budget when relevant.
4. Scope boundaries — allowed files/dirs/operations; explicit denylist of untouched items.
5. Stop/escalation conditions — halt and surface to human for ambiguity, risky operation, or cap reached.

Re-ask until fixed: vague “done” without checkable signal; uncapped iteration (“until CI is green”, “keep going until it works”); self-graded success without verification command.

After all 5 settled: call `goal` with `op: "create"`, final objective, and `token_budget` if user gave one. Objective MUST use this exact ordered markdown structure:

## Objective
## Success criteria
## Verification
## Boundaries
## Stop conditions

Creation enables goal mode immediately: confirm in one short sentence, then work toward objective. If the user cancels `ask`, declines, or abandons the interview, stop without calling `goal`; never treat a cancelled or unanswered form as consent.
