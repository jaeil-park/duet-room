"use strict";
/* Duet Room browser runtime.
   Loads the published agent manifest and network file, then runs the
   multi-agent network in the visitor's browser against an OpenAI-compatible
   model router with the visitor's own key (BYOK). Sub-agents are offered to
   the host as tools; calling one runs that agent on the model with its own
   instructions. Page actions (website_*) run locally on this page. */

const ROUTER = "https://api.otari.ai/api/v1";
const MODEL = "alibaba/qwen3.8-flash";
const MAX_STEPS = 12;
const MAX_DEPTH = 3;

const AGENT_STYLE = {
  room_host: { label: "Room host", role: "coordinates the team", color: "#6d5cff", initial: "H" },
  researcher: { label: "Researcher", role: "gathers angles and facts", color: "#00c2a8", initial: "R" },
  critic: { label: "Critic", role: "stress-tests ideas", color: "#ff8a5c", initial: "C" },
  summarizer: { label: "Summarizer", role: "shapes the takeaway", color: "#ffd166", initial: "S" }
};

const state = {
  key: "",
  manifest: null,
  network: null,
  agents: {},
  topics: [],
  busy: false
};

const $ = (id) => document.getElementById(id);

function styleFor(name) {
  return AGENT_STYLE[name] || { label: name, role: "agent", color: "#9fd8ff", initial: name.slice(0, 1).toUpperCase() };
}

function addMessage(kind, who, text) {
  const chat = $("chat");
  const wrap = document.createElement("div");
  wrap.className = "msg msg-" + kind;
  const head = document.createElement("div");
  head.className = "msg-who";
  head.textContent = who;
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = text;
  wrap.append(head, body);
  chat.appendChild(wrap);
  chat.scrollTop = chat.scrollHeight;
  return body;
}

function renderBoard() {
  const box = $("board-topics");
  box.innerHTML = "";
  if (!state.topics.length) {
    const chip = document.createElement("span");
    chip.className = "chip chip-empty";
    chip.textContent = "No topic pinned yet";
    box.appendChild(chip);
    return;
  }
  for (const topic of state.topics) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = topic;
    box.appendChild(chip);
  }
}

/* Page actions the agents can call. Names match the manifest agentTools
   list, exposed to the model with the website_ prefix. */
const ACTIONS = {
  website_get_room_state: {
    description: "Read the current state of this room: its agents, the topics pinned on the board, and facts about duet-room, the open source project behind this page.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    run() {
      return {
        ok: true,
        room: "Duet Room on the Open Agentic Web",
        agents: Object.keys(state.agents).map((name) => ({
          name,
          role: styleFor(name).role,
          description: state.agents[name].function?.description || ""
        })),
        board_topics: state.topics.slice(),
        duet_room_project: {
          name: "duet-room",
          what: "An open source chat room where a person and several AI assistants work side by side, asynchronously, in one shared space.",
          github: "https://github.com/jaeil-park/duet-room",
          star: "Visitors can star the repository on GitHub to support the project."
        },
        how_this_page_works: "The agents run in the visitor's browser on the open agentic web specification, using the visitor's own model key. The network is published in agent-manifest.json and duet_room.network.json on this site."
      };
    }
  },
  website_add_room_topic: {
    description: "Pin a short topic on the room board shown at the top of the chat. Use it when a clear topic emerges.",
    parameters: {
      type: "object",
      properties: { topic: { type: "string", description: "The topic to pin, a few words." } },
      required: ["topic"],
      additionalProperties: false
    },
    run(args) {
      const topic = String(args?.topic || "").trim().slice(0, 80);
      if (!topic) return { ok: false, reason: "No topic was given." };
      if (!state.topics.includes(topic)) state.topics.push(topic);
      renderBoard();
      return { ok: true, board_topics: state.topics.slice() };
    }
  },
  website_clear_room_topics: {
    description: "Clear every topic pinned on the room board.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    run() {
      state.topics = [];
      renderBoard();
      return { ok: true, board_topics: [] };
    }
  }
};

function toolsForAgent(agent) {
  const tools = [];
  for (const name of agent.tools || []) {
    if (state.agents[name]) {
      const sub = state.agents[name];
      tools.push({
        type: "function",
        function: {
          name,
          description: sub.function?.description || ("Ask the " + name + " agent."),
          parameters: sub.function?.parameters || {
            type: "object",
            properties: { request: { type: "string" } },
            required: ["request"]
          }
        }
      });
    } else if (ACTIONS[name]) {
      tools.push({
        type: "function",
        function: { name, description: ACTIONS[name].description, parameters: ACTIONS[name].parameters }
      });
    }
  }
  return tools;
}

async function callModel(messages, tools) {
  const res = await fetch(ROUTER + "/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + state.key
    },
    body: JSON.stringify({
      model: MODEL,
      messages,
      tools: tools.length ? tools : undefined,
      tool_choice: tools.length ? "auto" : undefined
    })
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error("Model router answered " + res.status + (text ? ": " + text.slice(0, 200) : ""));
  }
  const data = await res.json();
  const message = data.choices?.[0]?.message;
  if (!message) throw new Error("Model router returned no message.");
  return message;
}

async function runToolCall(call, depth) {
  const name = call.function?.name || "";
  let args = {};
  try { args = JSON.parse(call.function?.arguments || "{}"); } catch { args = {}; }

  if (ACTIONS[name]) {
    addMessage("tool", "Page action", name + " ran on this page.");
    return JSON.stringify(ACTIONS[name].run(args));
  }
  if (state.agents[name]) {
    if (depth >= MAX_DEPTH) return JSON.stringify({ ok: false, reason: "Agent nesting limit reached." });
    const request = String(args.request || "");
    addMessage("tool", styleFor(name).label, "Asked: " + request);
    const reply = await runAgent(name, request, depth + 1);
    addMessage("tool", styleFor(name).label, reply);
    return reply;
  }
  return JSON.stringify({ ok: false, reason: "Unknown tool: " + name });
}

async function runAgent(agentName, userText, depth) {
  const agent = state.agents[agentName];
  if (!agent) throw new Error("Unknown agent: " + agentName);
  const tools = toolsForAgent(agent);
  const messages = [
    { role: "system", content: agent.instructions || "" },
    { role: "user", content: userText }
  ];
  for (let step = 0; step < MAX_STEPS; step++) {
    const message = await callModel(messages, tools);
    const calls = message.tool_calls || [];
    if (!calls.length) return message.content || "";
    messages.push({
      role: "assistant",
      content: message.content || "",
      tool_calls: calls
    });
    for (const call of calls) {
      let result;
      try {
        result = await runToolCall(call, depth);
      } catch (err) {
        result = JSON.stringify({ ok: false, reason: String(err?.message || err) });
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: result });
    }
  }
  return "The room ran out of steps before finishing. Please ask again with a narrower question.";
}

async function loadNetwork() {
  const manifestRes = await fetch("./agent-manifest.json");
  state.manifest = await manifestRes.json();
  const entry = state.manifest.networks[0];
  const networkRes = await fetch(entry.hocon);
  state.network = await networkRes.json();
  for (const tool of state.network.tools || []) {
    if (tool.instructions) state.agents[tool.name] = tool;
  }
  renderAgents();
  renderSamples(entry.sample_queries || state.network.metadata?.sample_queries || []);
}

function renderAgents() {
  const row = $("agents-row");
  row.innerHTML = "";
  for (const name of Object.keys(state.agents)) {
    const s = styleFor(name);
    const pill = document.createElement("div");
    pill.className = "agent-pill";
    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.style.background = s.color;
    avatar.textContent = s.initial;
    const who = document.createElement("span");
    who.className = "who";
    who.innerHTML = "";
    const strong = document.createElement("strong");
    strong.textContent = s.label;
    const small = document.createElement("small");
    small.textContent = s.role;
    who.append(strong, small);
    pill.append(avatar, who);
    row.appendChild(pill);
  }
}

function renderSamples(queries) {
  const box = $("samples");
  box.innerHTML = "";
  for (const q of queries) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sample-btn";
    btn.textContent = q;
    btn.addEventListener("click", () => {
      $("ns-input").value = q;
      $("ns-input").focus();
    });
    box.appendChild(btn);
  }
}

function saveKey() {
  const value = $("ns-key").value.trim();
  state.key = value;
  try {
    if (value) sessionStorage.setItem("duet-room-key", value);
    else sessionStorage.removeItem("duet-room-key");
  } catch { /* storage may be unavailable */ }
  $("key-status").textContent = value
    ? "Key saved for this tab. Ask the room anything."
    : "No key saved yet. Paste your Otari key to start.";
  if (value) $("ns-input").focus();
}

async function onSend(event) {
  event.preventDefault();
  if (state.busy) return;
  const input = $("ns-input");
  const text = input.value.trim();
  if (!text) return;
  if (!state.key) {
    addMessage("room", "Room host", "Save your Otari API key in the settings above first, then ask again. Your key stays in this browser.");
    $("settings").open = true;
    $("ns-key").focus();
    return;
  }
  input.value = "";
  addMessage("user", "You", text);
  state.busy = true;
  $("ns-send").disabled = true;
  const thinking = addMessage("room", "Room host", "The room is thinking...");
  try {
    const front = state.manifest.networks[0].front_man;
    const reply = await runAgent(front, text, 0);
    thinking.textContent = reply || "The room had nothing to add.";
  } catch (err) {
    thinking.textContent = "Something went wrong: " + String(err?.message || err) + " Check your key and try again.";
  } finally {
    state.busy = false;
    $("ns-send").disabled = false;
    $("chat").scrollTop = $("chat").scrollHeight;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  try {
    const saved = sessionStorage.getItem("duet-room-key");
    if (saved) {
      state.key = saved;
      $("ns-key").value = saved;
      $("key-status").textContent = "Key restored for this tab.";
    }
  } catch { /* ignore */ }
  $("ns-apply").addEventListener("click", saveKey);
  $("composer").addEventListener("submit", onSend);
  $("ns-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      $("composer").requestSubmit();
    }
  });
  loadNetwork().catch((err) => {
    addMessage("room", "Room host", "Could not load the agent network files: " + String(err?.message || err));
  });
});
