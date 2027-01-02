/**
 * Reviewed risk of every tool a constrained profile may meet, by canonical
 * (cell, tool). This table is the authority: a contract sent by a caller, a
 * model or a tool description can only add restrictions. Multi-action tools
 * are listed by their most dangerous action. A tool missing here is unknown,
 * and unknown is refused under a constrained profile.
 */
import { checkCapability, type PolicyDecision, type PolicyProfile, type RiskTier } from './capability-policy.js';

const words = (list: string) => list.trim().split(/\s+/);

const REVIEWED: Record<string, Partial<Record<RiskTier, string[]>>> = {
  'hela-mitosis': {
    read: words(`analyze_tool_chain_performance analyze_tools convert_time generate_route_suggestions get_current_time
      get_prompt get_resource_set get_skill get_tool_chain_analysis list_mcp_servers list_skills load_instruction
      search_instructions search_prompts search_resource_sets search_skills suggest_skill_chain validate_tool_chain
      workflow_status`),
    write: words(`analyze_with_sequential_thinking brainstorming llm_decompose_task llm_query llm_suggest_route llm_summarize
      sequentialthinking workflow_cancel`),
  },
  'hela-genome': {
    read: words(`analyze_git_changes get_file_context get_project_guidance get_session_context get_timeline
      inspect_untrusted_text list_missions open_node query_data read_graph read_graph_stream search_feedback
      search_nodes search_priors security_scan`),
    write: words('create_mission initialize_memory insert_data update_mission'),
    destructive: words(`cache delete_data execute_sql export_data harness_sessions import_data memory_edit obsidian_vault
      set_project_root setup_pre_commit sync_central_memory update_data`),
  },
  'hela-membrane': {
    read: words(`compare_files find_files get_directory_size get_file_info list_directory read_file search_in_files
      verify_dataset_integrity`),
    write: words('create_directory stop_watching watch_file'),
    destructive: words('archive_files copy_file delete_file extract_archive move_file write_file'),
  },
  'hela-nucleus': {
    privileged: words(`execute_command terminal_cat terminal_grep terminal_ls terminal_session_close
      terminal_session_list transfer_file`),
  },
  'hela-ribosome': {
    read: words('agent_info agent_list opencode_models opencode_stats opencode_status session_info session_list'),
    destructive: words('agent_close opencode_import opencode_session_delete session_close session_prune'),
    privileged: words(`agent_create agent_fork agent_send agent_spawn opencode_auth_list opencode_db opencode_export
      opencode_mcp_list opencode_server_spawn session_hook session_read session_resize session_signal session_spawn
      session_wait session_write`),
  },
  'hela-enzyme': {
    read: words(`academic_search archive_org_search citation_formatter content_deduplication content_sentiment_analysis
      content_summarizer extract_content fact_checker google_search keyword_extraction multi_site_search
      research_assistant research_brief search_trends url_metadata_extractor wikipedia_get
      wikipedia_get_pages_in_category wikipedia_page_languages wikipedia_random wikipedia_search`),
    destructive: words('data_export research_session_manager'),
  },
  'hela-cytosol': {
    read: words(`browser_assert browser_cache_stats browser_get_content browser_get_state browser_health
      browser_list_dialogs browser_list_sessions browser_list_tabs browser_observe browser_screenshot
      browser_state_diff browser_wait`),
    privileged: words(`browser_click browser_evaluate browser_export_state browser_fill_form browser_get_captured_apis
      browser_get_cookies browser_load_session browser_navigate browser_press browser_replay_macro
      browser_save_session browser_select browser_type browser_upload`),
  },
  'hela-phenotype': {
    read: words(`brand_list detect_genre evaluate_style get_component get_cross_cutting_rules get_ellis_ui_template
      get_reference list_ellis_ui_designs list_installed_skills list_options list_themes palette validate_combo`),
    destructive: words('export_project'),
  },
  'hela-receptor': {
    read: words(`app_current app_list device_info device_list file_list screenshot ui_dump ui_find_element ui_get_state
      ui_wait_for_element version wait`),
    destructive: words('app_install app_uninstall file_pull file_push'),
    privileged: words(`app_start app_stop clipboard_get clipboard_set connect_wifi disconnect_wifi drag_drop form_fill
      input_text key_event long_press shell_exec swipe tap ui_smart_fill ui_tap_element`),
  },
  'hela-plastid': {
    read: words(`get_agent_instructions get_api_docs get_blender_helpers get_blendfile_summary get_modeling_patterns
      get_object_details get_scene_summary`),
    destructive: words('render_output save_blend'),
    privileged: words('execute_blender_code execute_staged_refinement'),
  },
};

const RISKS = new Map<string, Map<string, RiskTier>>(Object.entries(REVIEWED).map(([cell, tiers]) => [
  cell,
  new Map(Object.entries(tiers).flatMap(([risk, tools]) => tools.map((tool) => [tool, risk as RiskTier] as const))),
]));

export function reviewedRisk(server: string, tool: string): RiskTier | undefined {
  return (RISKS.get(server) ?? RISKS.get(`hela-${server}`))?.get(tool);
}

/** The decision for one dispatch, on the resolved (server, tool). */
export function checkDispatch(server: string, tool: string, profile: PolicyProfile): PolicyDecision {
  const capability = `${server}/${tool}`;
  const risk = reviewedRisk(server, tool);
  if (!risk) {
    return profile.approvePrivileged
      ? { allowed: false, reason: `'${capability}' has no reviewed risk contract under profile '${profile.name}'`, requiresApproval: true }
      : { allowed: true, reason: `'${capability}' has no reviewed risk contract; permitted by profile '${profile.name}'`, requiresApproval: false };
  }
  return checkCapability({
    capability, operation: tool, risk, idempotent: risk === 'read', openWorld: true, requiresApproval: false,
    timeoutMs: 0, sideEffects: [], secretsExposure: 'possible', provenanceRequired: false,
  }, profile);
}
