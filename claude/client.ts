import { query as claudeQuery, type SDKMessage, type CanUseTool } from "@anthropic-ai/claude-code";
import { resolve, normalize, sep } from "node:path";

/**
 * Create a canUseTool guard that restricts file writes to the workspace directory.
 * Read and execute operations are allowed everywhere.
 */
function createWorkspaceWriteGuard(workspaceRootDir: string, cwd: string): CanUseTool {
  const normalizedRoot = normalize(resolve(workspaceRootDir));

  return async (toolName: string, input: Record<string, unknown>) => {
    // Write-capable tools and their path input keys
    const writeToolPaths: Record<string, string> = {
      'Write': 'file_path',
      'Edit': 'file_path',
      'NotebookEdit': 'notebook_path',
    };

    const pathKey = writeToolPaths[toolName];
    if (pathKey) {
      const filePath = input[pathKey] as string;
      if (filePath) {
        const resolvedPath = normalize(resolve(cwd, filePath));
        if (resolvedPath !== normalizedRoot && !resolvedPath.startsWith(normalizedRoot + sep)) {
          console.warn(`[Security] Blocked write outside workspace: ${toolName} -> ${filePath} (resolved: ${resolvedPath})`);
          return {
            behavior: 'deny' as const,
            message: `Write operations are restricted to the workspace directory (${workspaceRootDir}). The path "${filePath}" is outside the allowed area. You can read files outside workspace but cannot write to them.`,
          };
        }
      }
    }

    return { behavior: 'allow' as const, updatedInput: input };
  };
}

// Clean session ID (remove unwanted characters)
export function cleanSessionId(sessionId: string): string {
  return sessionId
    .trim()                           // Remove leading/trailing whitespace
    .replace(/^`+|`+$/g, '')         // Remove leading/trailing backticks
    .replace(/^```\n?|\n?```$/g, '') // Remove code block markers
    .replace(/[\r\n]/g, '')          // Remove line breaks
    .trim();                         // Remove whitespace again
}

// Model options for the AI CLI
// NOTE: Only model selection is supported by the CLI
export interface ClaudeModelOptions {
  model?: string;
}

// Instruction appended to every AI session system prompt. This bot's process
// can be restarted at any time (and CLI sessions can be pruned), so we ask
// the AI to keep a durable, human-readable progress file in each channel's
// working directory. On restart the bot re-injects this file (see index.ts
// priming), letting a fresh session pick up where the last one left off.
export const PROGRESS_FILE_INSTRUCTION =
  `You are running as a Discord-triggered AI Bot session, and this process may be ` +
  `restarted at any time. Maintain a concise running progress file named PROGRESS.md in ` +
  `your current working directory. Update it at meaningful milestones (not after every ` +
  `trivial step) with: the current task/goal, key decisions made, what's completed, what's ` +
  `next, and any important state or file paths. Keep it a tight summary rather than a full ` +
  `transcript, so that a future session can read PROGRESS.md and resume the work after a restart.`;

// How long background agents may keep working after the last turn. The CLI
// stops them 10m after the last turn by default, and 30m still cut off
// multi-hour builds (a product, a plugin suite) mid-flight. The bot's
// subagent watchdog below uses the same limit. Spawned CLIs inherit this env.
const BACKGROUND_AGENT_CEILING_MS = 3 * 60 * 60 * 1000;
if (!Deno.env.get("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS")) {
  Deno.env.set("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", String(BACKGROUND_AGENT_CEILING_MS));
}

// Wrapper for the AI CLI query function
export async function sendToClaudeCode(
  workDir: string,
  prompt: string,
  controller: AbortController,
  sessionId?: string,
  onChunk?: (text: string) => void,
  // deno-lint-ignore no-explicit-any
  onStreamJson?: (json: any) => void,
  continueMode?: boolean,
  modelOptions?: ClaudeModelOptions,
  workspaceRootDir?: string,
  // deno-lint-ignore no-explicit-any
  mcpServers?: Record<string, any>
): Promise<{
  response: string;
  sessionId?: string;
  cost?: number;
  duration?: number;
  modelUsed?: string;
  stderrOutput?: string;
}> {
  const messages: SDKMessage[] = [];
  let fullResponse = "";
  let resultSessionId: string | undefined;
  let modelUsed = modelOptions?.model || "Default";
  
  // Clean up session ID
  const cleanedSessionId = sessionId ? cleanSessionId(sessionId) : undefined;
  
  // Captured stderr output for diagnostics
  const stderrLines: string[] = [];

  // Wrap with comprehensive error handling
  const executeWithErrorHandling = async (overrideModel?: string, skipResume?: boolean) => {
    try {
      // Determine which model to use
      const modelToUse = overrideModel || modelOptions?.model;
      const shouldResume = cleanedSessionId && !continueMode && !skipResume;

      const queryOptions = {
        prompt,
        abortController: controller,
        options: {
          cwd: workDir,
          pathToClaudeCodeExecutable: Deno.env.get("CLAUDE_PATH") || "claude",
          permissionMode: "bypassPermissions" as const,
          appendSystemPrompt: PROGRESS_FILE_INSTRUCTION,
          ...(workspaceRootDir && { canUseTool: createWorkspaceWriteGuard(workspaceRootDir, workDir) }),
          verbose: true,
          outputFormat: "stream-json",
          ...(continueMode && { continue: true }),
          ...(shouldResume && { resume: cleanedSessionId }),
          ...(modelToUse && { model: modelToUse }),
          ...(mcpServers && Object.keys(mcpServers).length > 0 && { mcpServers }),
          stderr: (data: string) => {
            stderrLines.push(data);
            console.error(`[AI CLI stderr]: ${data}`);
          },
        },
      };

      console.log(`AI Bot: Running with ${modelToUse || 'default'} model in cwd: ${workDir}`);
      if (continueMode) {
        console.log(`Continue mode: Reading latest conversation in directory`);
      } else if (shouldResume) {
        console.log(`Session resuming with ID: ${cleanedSessionId}`);
      } else if (cleanedSessionId && skipResume) {
        console.log(`Skipping session resume (previous attempt failed), starting fresh`);
      }

      console.log(`AI Bot: Creating query iterator...`);
      const iterator = claudeQuery(queryOptions);
      console.log(`AI Bot: Iterator created, starting to read messages...`);
      const currentMessages: SDKMessage[] = [];
      let currentResponse = "";
      let currentSessionId: string | undefined;
      let messageCount = 0;

      // Startup timeout: abort if no first message within 30 seconds
      const STARTUP_TIMEOUT = 30000;
      // Activity timeout: abort if no messages for 5 minutes (handles hung CLI)
      const ACTIVITY_TIMEOUT = 5 * 60 * 1000;
      // Extended timeout when sub-agents (Task tool) are running
      const SUBAGENT_TIMEOUT = BACKGROUND_AGENT_CEILING_MS;
      // How often to send heartbeat messages while sub-agents work
      const HEARTBEAT_INTERVAL = 2 * 60 * 1000;

      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      let pendingSubagents = 0;
      // Background agents (Agent tool, run_in_background) return a tool_result
      // immediately and keep working silently — often after the turn ends,
      // while the CLI waits for them. Once one is launched, keep the extended
      // timeout for the rest of the run so the watchdog doesn't kill it.
      let backgroundAgentLaunched = false;
      let subagentStartTime = 0;
      let heartbeatIntervalId: ReturnType<typeof setInterval> | null = null;

      const resetActivityTimeout = (duration?: number) => {
        if (timeoutId) clearTimeout(timeoutId);
        const timeout = duration || ACTIVITY_TIMEOUT;
        if (!controller.signal.aborted) {
          timeoutId = setTimeout(() => {
            if (!controller.signal.aborted) {
              console.error(`Claude Code: ACTIVITY TIMEOUT — no messages for ${timeout / 1000}s after ${messageCount} messages. Aborting.`);
              controller.abort();
            }
          }, timeout);
        }
      };

      const startSubagentHeartbeat = () => {
        if (heartbeatIntervalId) return;
        heartbeatIntervalId = setInterval(() => {
          if (pendingSubagents > 0 && onStreamJson && !controller.signal.aborted) {
            const elapsed = Date.now() - subagentStartTime;
            console.log(`Claude Code: Sub-agent heartbeat — ${pendingSubagents} agent(s) running for ${Math.floor(elapsed / 60000)}m`);
            onStreamJson({
              type: '__heartbeat',
              elapsed_ms: elapsed,
              pending_subagents: pendingSubagents,
            });
            resetActivityTimeout(SUBAGENT_TIMEOUT);
          }
        }, HEARTBEAT_INTERVAL);
      };

      const stopSubagentHeartbeat = () => {
        if (heartbeatIntervalId) {
          clearInterval(heartbeatIntervalId);
          heartbeatIntervalId = null;
        }
      };

      // Start with the startup timeout
      if (!controller.signal.aborted) {
        timeoutId = setTimeout(() => {
          if (messageCount === 0 && !controller.signal.aborted) {
            const stderrSummary = stderrLines.join('\n').substring(0, 500);
            console.error(`Claude Code: STARTUP TIMEOUT — no messages received after ${STARTUP_TIMEOUT / 1000}s. stderr: ${stderrSummary}`);
            controller.abort();
          }
        }, STARTUP_TIMEOUT);
      }

      for await (const message of iterator) {
        messageCount++;
        if (messageCount === 1) {
          console.log(`Claude Code: First message received (type: ${message.type})`);
        }
        // Reset activity timeout (use extended timeout if sub-agents are running)
        resetActivityTimeout(pendingSubagents > 0 || backgroundAgentLaunched ? SUBAGENT_TIMEOUT : undefined);
        // Check AbortSignal to stop iteration
        if (controller.signal.aborted) {
          console.log(`Claude Code: Abort signal detected, stopping iteration`);
          break;
        }

        currentMessages.push(message);

        // For JSON streams, call dedicated callback
        if (onStreamJson) {
          onStreamJson(message);
        }

        // Track sub-agent spawns (Task tool) — these cause long stream silences
        // deno-lint-ignore no-explicit-any
        if (message.type === 'assistant' && (message as any).message?.content) {
          // deno-lint-ignore no-explicit-any
          const taskTools = (message as any).message.content.filter(
            // deno-lint-ignore no-explicit-any
            (c: any) => c.type === 'tool_use' && (c.name === 'Task' || c.name === 'Agent')
          );
          // Agent defaults to background; Task only when explicitly asked.
          // deno-lint-ignore no-explicit-any
          if (taskTools.some((c: any) => c.name === 'Agent' ? c.input?.run_in_background !== false : c.input?.run_in_background === true)) {
            backgroundAgentLaunched = true;
          }
          // Long shell work is silent too: a background Bash or a Monitor wait
          // re-invokes the model when it finishes (often after the turn ends),
          // and a foreground Bash may legitimately run up to its own timeout.
          // Without this the 5-minute watchdog kills the turn before the final
          // reply is posted, and the channel just goes quiet.
          // deno-lint-ignore no-explicit-any
          const toolUses = (message as any).message.content.filter((c: any) => c.type === 'tool_use');
          // deno-lint-ignore no-explicit-any
          if (toolUses.some((c: any) => c.name === 'Monitor' || (c.name === 'Bash' && c.input?.run_in_background === true))) {
            backgroundAgentLaunched = true;
            resetActivityTimeout(SUBAGENT_TIMEOUT);
          } else {
            const longest = Math.max(0, ...toolUses
              // deno-lint-ignore no-explicit-any
              .filter((c: any) => c.name === 'Bash' && typeof c.input?.timeout === 'number')
              // deno-lint-ignore no-explicit-any
              .map((c: any) => c.input.timeout as number));
            if (longest + 60_000 > ACTIVITY_TIMEOUT && !backgroundAgentLaunched && pendingSubagents === 0) {
              resetActivityTimeout(longest + 60_000);
            }
          }
          if (taskTools.length > 0) {
            pendingSubagents += taskTools.length;
            if (subagentStartTime === 0) subagentStartTime = Date.now();
            console.log(`Claude Code: ${taskTools.length} sub-agent(s) spawned (${pendingSubagents} total pending)`);
            startSubagentHeartbeat();
            resetActivityTimeout(SUBAGENT_TIMEOUT);
          }
        }

        // Track tool_results coming back (sub-agents completing)
        // deno-lint-ignore no-explicit-any
        if (message.type === 'user' && (message as any).message?.content) {
          // deno-lint-ignore no-explicit-any
          const toolResults = (message as any).message.content.filter(
            // deno-lint-ignore no-explicit-any
            (c: any) => c.type === 'tool_result'
          );
          if (toolResults.length > 0 && pendingSubagents > 0) {
            pendingSubagents = Math.max(0, pendingSubagents - toolResults.length);
            if (pendingSubagents === 0) {
              console.log(`Claude Code: All sub-agents completed (ran for ${Math.floor((Date.now() - subagentStartTime) / 60000)}m)`);
              stopSubagentHeartbeat();
              subagentStartTime = 0;
              resetActivityTimeout(backgroundAgentLaunched ? SUBAGENT_TIMEOUT : undefined); // Back to normal timeout unless bg agents are out
            }
          }
        }

        // For text messages, send chunks
        // Skip for JSON stream output as it's handled by onStreamJson
        if (message.type === 'assistant' && message.message.content && !onStreamJson) {
          const textContent = message.message.content
            // deno-lint-ignore no-explicit-any
            .filter((c: any) => c.type === 'text')
            // deno-lint-ignore no-explicit-any
            .map((c: any) => c.text)
            .join('');

          if (textContent && onChunk) {
            onChunk(textContent);
          }
          currentResponse = textContent;
        }

        // Save session information
        if ('session_id' in message && message.session_id) {
          currentSessionId = message.session_id;
        }
      }

      // Clean up timers
      stopSubagentHeartbeat();
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }

      console.log(`Claude Code: Iterator finished. Total messages: ${messageCount}, sessionId: ${currentSessionId || 'none'}`);

      return {
        messages: currentMessages,
        response: currentResponse,
        sessionId: currentSessionId,
        aborted: controller.signal.aborted,
        modelUsed: modelToUse || "Default",
        stderrOutput: stderrLines.join('\n'),
      };
    // deno-lint-ignore no-explicit-any
    } catch (error: any) {
      // Properly handle process exit code 143 (SIGTERM) and AbortError
      if (error.name === 'AbortError' ||
          controller.signal.aborted ||
          (error.message && error.message.includes('exited with code 143'))) {
        console.log(`Claude Code: Process terminated by abort signal`);
        return {
          messages: [],
          response: "",
          // Keep the conversation: an aborted turn is still resumable.
          sessionId: cleanedSessionId,
          aborted: true,
          modelUsed: "Default",
          stderrOutput: stderrLines.join('\n'),
        };
      }
      // Attach stderr to the error for the caller
      error.stderrOutput = stderrLines.join('\n');
      throw error;
    }
  };
  
  // First try with specified model (or default)
  try {
    const result = await executeWithErrorHandling();
    
    if (result.aborted) {
      // Return the session ID so the next message resumes instead of starting
      // a fresh, memoryless session (that's how a cancelled or timed-out
      // channel used to lose its whole context).
      return { response: "Request was cancelled", sessionId: result.sessionId || cleanedSessionId, modelUsed: result.modelUsed, stderrOutput: result.stderrOutput };
    }

    messages.push(...result.messages);
    fullResponse = result.response;
    resultSessionId = result.sessionId;
    modelUsed = result.modelUsed;

    // Get information from the last message
    const lastMessage = messages[messages.length - 1];

    return {
      response: fullResponse || "No response received",
      sessionId: resultSessionId,
      cost: 'total_cost_usd' in lastMessage ? lastMessage.total_cost_usd : undefined,
      duration: 'duration_ms' in lastMessage ? lastMessage.duration_ms : undefined,
      modelUsed,
      stderrOutput: result.stderrOutput,
    };
  // deno-lint-ignore no-explicit-any
  } catch (error: any) {
    // For exit code 1 errors, retry without session resume (may be a bad session)
    // and fall back to Sonnet 4 as the model
    if (error.message && (error.message.includes('exit code 1') || error.message.includes('exited with code 1'))) {
      console.log("Exit code 1 detected — retrying with Sonnet 4 (without session resume)...");

      try {
        const retryResult = await executeWithErrorHandling("claude-sonnet-4-20250514", true);
        
        if (retryResult.aborted) {
          return { response: "Request was cancelled", modelUsed: retryResult.modelUsed };
        }
        
        // Get information from the last message
        const lastRetryMessage = retryResult.messages[retryResult.messages.length - 1];
        
        return {
          response: retryResult.response || "No response received",
          sessionId: retryResult.sessionId,
          cost: 'total_cost_usd' in lastRetryMessage ? lastRetryMessage.total_cost_usd : undefined,
          duration: 'duration_ms' in lastRetryMessage ? lastRetryMessage.duration_ms : undefined,
          modelUsed: retryResult.modelUsed
        };
      // deno-lint-ignore no-explicit-any
      } catch (retryError: any) {
        // If Sonnet 4 also fails
        if (retryError.name === 'AbortError' || 
            controller.signal.aborted || 
            (retryError.message && retryError.message.includes('exited with code 143'))) {
          return { response: "Request was cancelled", modelUsed: "Claude Sonnet 4" };
        }
        
        retryError.message += '\n\n⚠️ Both default model and Sonnet 4 encountered errors. Please wait a moment and try again.';
        throw retryError;
      }
    }
    
    throw error;
  }
}