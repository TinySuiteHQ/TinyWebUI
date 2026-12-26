/**
 * The events a running turn streams to the browser, as `data: {"type": ...}`
 * lines. Shared by both sides: the server imports this file to emit them
 * (server/chat/runs.ts, llm.ts, tool_executor.ts, harness/agent.ts) and the page
 * imports it to handle them (web/src/model/turn_model.ts, whose handler table
 * is typed against EventType, so a new event will not compile until handled).
 */
export const EVENT = Object.freeze({
  CHAT: 'chat',                     // the run's chat id and title, first on every stream
  USER: 'user',                     // a user message the run added (queued follow-up, steering)
  QUEUE: 'queue',                   // what is waiting to be sent into this chat
  NEXT_RUN: 'next_run',             // a queued follow-up is starting as a new run
  REASONING: 'reasoning',           // a chunk of the model's thinking
  TEXT: 'text',                     // a chunk of the model's answer
  REPLY: 'reply',                   // the assistant's message to the person starts; what came before was its work
  REACTION: 'reaction',             // a reaction was set on a message (the assistant chat)
  TOOL_CALL: 'tool_call',           // the model called a tool
  TOOL_RESULT: 'tool_result',       // that call's result
  SCREENSHOT: 'screenshot',         // a picture of the page a browser call left, for the person (the model's copy, when its server sends one, goes only into its next request)
  APPROVAL: 'approval',             // a call waits for the user's allow / deny
  APPROVAL_DONE: 'approval_done',   // the user decided
  QUESTION: 'question',             // ask_user put a question to the user
  QUESTION_DONE: 'question_done',   // it was answered, skipped, timed out or cancelled
  TASKS: 'tasks',                   // the chat's checklist changed
  COMPACTED: 'compacted',           // older context was compacted this turn
  USAGE: 'usage',                   // token usage for one model round
  NOTICE: 'notice',                 // something worth telling the user, not an error
  ERROR: 'error',                   // the run failed or was stopped
  DELIVERY: 'delivery',             // a completed reply or automation result is available to read
  DONE: 'done'                      // the turn finished
} as const);

export type EventType = typeof EVENT[keyof typeof EVENT];

/**
 * On a NOTICE that says a request is being tried again: which try this is.
 * The page keeps only the newest of these per turn, as one line that counts
 * up, instead of a stack of them.
 */
export type RetryInfo = { attempt: number, of: number };

/**
 * Why a run failed, on an ERROR, where the page can offer a way out: the
 * model could not be reached (try again, check its settings), or the person
 * stopped it (nothing to fix). `detail` carries what went wrong underneath.
 */
export const ERROR_KIND = Object.freeze({
  CONNECTION: 'connection',
  STOPPED: 'stopped'
} as const);
export type ErrorKind = typeof ERROR_KIND[keyof typeof ERROR_KIND];
