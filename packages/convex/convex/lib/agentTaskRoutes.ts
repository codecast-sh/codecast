// The CLI routes for triggers (`cast trigger`, the agent_tasks table): create, list, claim, run and edit them,
// kept out of http.ts, which may not grow.
import type { HttpRouter } from "convex/server";
import { api, internal } from "../_generated/api";
import { httpAction } from "../_generated/server";
import { registerCliPreflight } from "./cliRoute";

/** What the trigger just written will not hear. The write stands whatever this answers. */
const unheard = (ctx: { runQuery: any }, api_token: string, task_id: string): Promise<{ unheard_deploys?: string }> =>
  ctx.runQuery(internal.agentTasks.unheardDeploysOf, { api_token, task_id }).catch(() => ({}));

export function registerAgentTaskRoutes(http: HttpRouter): void {
  http.route({
    path: "/cli/tasks/create",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result: any = await ctx.runMutation(api.agentTasks.createTask, body);
        // `task_id` stays a bare string on the wire — older CLIs read it directly.
        // `short_id` ("tr-42") is additive: the handle newer CLIs print and the
        // agent quotes.
        return new Response(JSON.stringify({ task_id: result?.id ?? result, short_id: result?.short_id, ...(await unheard(ctx, body.api_token, result?.id ?? result)) }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const status = msg.includes("Unauthorized") ? 401 : 500;
        return new Response(JSON.stringify({ error: msg }), {
          status,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/create");

  http.route({
    path: "/cli/tasks/list",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runQuery(api.agentTasks.listTasks, {
          api_token: body.api_token,
          status: body.status,
          ...(body.project_id ? { project_id: body.project_id } : {}),
          ...(typeof body.include_finished === "boolean" ? { include_finished: body.include_finished } : {}),
          ...(body.stopped ? { stopped: body.stopped } : {}),
          ...(typeof body.originating_conversation_id === "string" ? { originating_conversation_id: body.originating_conversation_id } : {}), ...(Array.isArray(body.refs) ? { refs: body.refs.filter((r: unknown) => typeof r === "string").slice(0, 200) } : {}),
          // The gate's (lib/noMemory.ts): which sessions the answer leaves untitled.
          ...(body.agent_read === true ? { agent_read: true } : {}), ...(body.no_memory === true ? { no_memory: true } : {}),
        });
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  http.route({
    path: "/cli/tasks/resolve",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runQuery(api.agentTasks.resolveTask, {
          api_token: body.api_token,
          ref: String(body.ref ?? ""),
        });
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/list");

  http.route({
    path: "/cli/tasks/due",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runQuery(api.agentTasks.getDueTasks, {
          api_token: body.api_token,
          limit: body.limit,
        });
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/due");

  http.route({
    path: "/cli/tasks/claim",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runMutation(api.agentTasks.claimTask, {
          api_token: body.api_token,
          task_id: body.task_id,
          daemon_id: body.daemon_id,
        });
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/claim");

  http.route({
    path: "/cli/tasks/renew-lease",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runMutation(api.agentTasks.renewLease, {
          api_token: body.api_token,
          task_id: body.task_id,
          daemon_id: body.daemon_id,
        });
        return new Response(JSON.stringify({ success: result }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/renew-lease");

  http.route({
    path: "/cli/tasks/complete",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runMutation(api.agentTasks.completeTaskRun, {
          api_token: body.api_token,
          task_id: body.task_id,
          ...(body.daemon_id ? { daemon_id: body.daemon_id } : {}),
          summary: body.summary,
          conversation_id: body.conversation_id,
          run_session_uuid: body.run_session_uuid,
          ...(body.needs_attention !== undefined ? { needs_attention: !!body.needs_attention } : {}),
          ...(typeof body.rearm_at === "number" ? { rearm_at: body.rearm_at } : {}),
        });
        // Echoed so the CLI can tell a backend that books the recheck from one
        // that predates it and dropped the field.
        return new Response(JSON.stringify({ success: result, ...(result && typeof body.rearm_at === "number" ? { rearm_at: body.rearm_at } : {}) }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/complete");

  http.route({
    path: "/cli/tasks/fail",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runMutation(api.agentTasks.failTaskRun, {
          api_token: body.api_token,
          task_id: body.task_id,
          daemon_id: body.daemon_id,
          error: body.error,
        });
        return new Response(JSON.stringify({ success: result }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/fail");

  http.route({
    path: "/cli/tasks/cancel",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runMutation(api.agentTasks.cancelTask, {
          api_token: body.api_token,
          task_id: body.task_id,
        });
        return new Response(JSON.stringify({ success: result }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/cancel");

  http.route({
    path: "/cli/tasks/pause",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runMutation(api.agentTasks.pauseTask, {
          api_token: body.api_token,
          task_id: body.task_id,
        });
        return new Response(JSON.stringify({ success: result }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/pause");

  http.route({
    path: "/cli/tasks/resume",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runMutation(api.agentTasks.resumeTask, {
          api_token: body.api_token,
          task_id: body.task_id,
        });
        return new Response(JSON.stringify({ success: result, ...(result ? await unheard(ctx, body.api_token, body.task_id) : {}) }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/resume");

  http.route({
    path: "/cli/tasks/run",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runMutation(api.agentTasks.runTaskNow, {
          api_token: body.api_token,
          task_id: body.task_id,
          ...(typeof body.focus === "string" ? { focus: body.focus } : {}),
        });
        return new Response(JSON.stringify({ success: result }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/run");

  // `cast trigger update` — edit a trigger in place; every effective edit is
  // recorded in agent_task_revisions (version history + audit log).
  http.route({
    path: "/cli/tasks/update",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runMutation(api.agentTasks.updateTask, {
          api_token: body.api_token,
          task_id: body.task_id,
          title: body.title,
          prompt: body.prompt,
          schedule_type: body.schedule_type,
          run_at: body.run_at,
          interval_ms: body.interval_ms,
          event_filter: body.event_filter,
          mode: body.mode,
          agent_type: body.agent_type,
          model: body.model,
          cc_account: body.cc_account,
          claude_profile: body.claude_profile,
          codex_profile: body.codex_profile,
          opencode_profile: body.opencode_profile,
          profile: body.profile,
          project_path: body.project_path,
          max_runtime_ms: body.max_runtime_ms,
          watch: body.watch,
          precheck: body.precheck,
          precheck_mode: body.precheck_mode,
          originating_conversation_id: body.originating_conversation_id,
          target_conversation_id: body.target_conversation_id,
          wake_creator: body.wake_creator,
          created_device_id: body.created_device_id,
          originating_session_ref: body.originating_session_ref,
          target_session_ref: body.target_session_ref,
          created_by_session_ref: body.created_by_session_ref,
        });
        return new Response(JSON.stringify({ success: result.ok, changed: result.changed, status: result.status, ...(result.ok ? await unheard(ctx, body.api_token, body.task_id) : {}) }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/update");

  // `cast trigger history` — the trigger's edit log with actor names resolved.
  http.route({
    path: "/cli/tasks/history",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      };
      try {
        const body = await request.json();
        const result = await ctx.runQuery(api.agentTasks.listRevisions, {
          api_token: body.api_token,
          task_id: body.task_id,
          before: body.before,
        });
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: msg }), {
          status: msg.includes("Unauthorized") ? 401 : 500,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }),
  });

  registerCliPreflight(http, "/cli/tasks/history");
}
