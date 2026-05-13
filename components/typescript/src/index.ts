import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { config as loadEnv } from "dotenv";
import { createAgent, AIMessage, ToolMessage } from "langchain";
import path from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { cors } from "hono/cors";
import { createNodeWebSocket } from "@hono/node-ws";
import type { WSContext } from "hono/ws";
import type WebSocket from "ws";
import { iife, writableIterator } from "./utils";
import { MemorySaver } from "@langchain/langgraph";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { v4 as uuidv4 } from "uuid";
import OpenAI from "openai";
import { CARTESIA_TTS_SYSTEM_PROMPT, CartesiaTTS } from "./cartesia";
import { AssemblyAISTT } from "./assemblyai/index";
import type {
  IngredientCategory,
  KitchenClientEvent,
  KitchenIngredient,
  KitchenOrder,
  KitchenOrderStatus,
  KitchenServerEvent,
  VoiceAgentEvent,
} from "./types";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STATIC_DIR = path.join(__dirname, "../../web/dist");
loadEnv({ path: path.join(__dirname, "../../../.env") });
const PORT = parseInt(process.env.PORT ?? "8000");

if (!existsSync(STATIC_DIR)) {
  console.error(
    `Web build not found at ${STATIC_DIR}.\n` +
      "Run 'make build-web' or 'make dev-ts' from the project root."
  );
  process.exit(1);
}

const app = new Hono();
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

app.use("/*", cors());

const kitchenOrders: KitchenOrder[] = [];
const kitchenIngredients: KitchenIngredient[] = [
  { id: "pan-blanco", name: "Pan blanco", category: "pan", quantity: 12 },
  { id: "pan-integral", name: "Pan integral", category: "pan", quantity: 10 },
  { id: "pan-centeno", name: "Pan de centeno", category: "pan", quantity: 8 },
  { id: "lechuga", name: "Lechuga", category: "vegetales", quantity: 20 },
  { id: "tomate", name: "Tomate", category: "vegetales", quantity: 18 },
  { id: "cebolla", name: "Cebolla", category: "vegetales", quantity: 15 },
  { id: "pepinillos", name: "Pepinillos", category: "vegetales", quantity: 12 },
  { id: "pavo", name: "Pavo", category: "carnes", quantity: 10 },
  { id: "jamon", name: "Jamon", category: "carnes", quantity: 10 },
  { id: "res", name: "Carne de res", category: "carnes", quantity: 8 },
  { id: "pollo", name: "Pollo", category: "carnes", quantity: 9 },
  { id: "queso-suizo", name: "Queso suizo", category: "quesos", quantity: 10 },
  { id: "queso-cheddar", name: "Queso cheddar", category: "quesos", quantity: 10 },
  { id: "queso-provolone", name: "Queso provolone", category: "quesos", quantity: 8 },
  { id: "mayonesa", name: "Mayonesa", category: "aderezos", quantity: 20 },
  { id: "mostaza", name: "Mostaza", category: "aderezos", quantity: 20 },
  { id: "salsa-chipotle", name: "Salsa chipotle", category: "aderezos", quantity: 12 },
  { id: "salsa-bbq", name: "Salsa BBQ", category: "aderezos", quantity: 12 },
];
const kitchenClients = new Set<WSContext<WebSocket>>();
const validKitchenStatuses: KitchenOrderStatus[] = [
  "nuevo",
  "en preparacion",
  "listo",
];
const categoryLabels: Record<IngredientCategory, string> = {
  pan: "Pan",
  vegetales: "Vegetales",
  carnes: "Carnes",
  quesos: "Quesos",
  aderezos: "Aderezos",
};
const ingredientAliases: Record<string, string[]> = {
  "pan-blanco": ["white bread", "blanco"],
  "pan-integral": ["whole wheat", "wheat bread", "integral"],
  "pan-centeno": ["rye", "rye bread", "centeno"],
  lechuga: ["lettuce"],
  tomate: ["tomato"],
  cebolla: ["onion"],
  pepinillos: ["pickles", "pickle"],
  pavo: ["turkey"],
  jamon: ["ham", "jamon", "jamón"],
  res: ["roast beef", "beef", "carne", "carne de res"],
  pollo: ["chicken"],
  "queso-suizo": ["swiss", "swiss cheese", "suizo"],
  "queso-cheddar": ["cheddar"],
  "queso-provolone": ["provolone"],
  mayonesa: ["mayo", "mayonnaise"],
  mostaza: ["mustard"],
  "salsa-chipotle": ["chipotle"],
  "salsa-bbq": ["bbq", "barbecue"],
};

function extractOrderItems(orderSummary: string): string[] {
  return orderSummary
    .split(/\n|,|;|\sy\s/gi)
    .map((item) => item.replace(/^[-*]\s*/, "").trim())
    .filter(Boolean);
}

function normalizeIngredientName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}

function findIngredient(value: string): KitchenIngredient | undefined {
  const normalizedValue = normalizeIngredientName(value);
  return kitchenIngredients.find((ingredient) => {
    const names = [ingredient.name, ingredient.id, ...(ingredientAliases[ingredient.id] ?? [])];
    return names.some((name) => normalizeIngredientName(name) === normalizedValue);
  });
}

function formatAvailableIngredients(): string {
  return (Object.keys(categoryLabels) as IngredientCategory[])
    .map((category) => {
      const available = kitchenIngredients
        .filter((ingredient) => ingredient.category === category && ingredient.quantity > 0)
        .map((ingredient) => `${ingredient.name} (${ingredient.quantity})`);
      return `${categoryLabels[category]}: ${available.length ? available.join(", ") : "sin stock"}`;
    })
    .join("\n");
}

function buildInventorySystemMessage(): string {
  return `Inventario actual disponible:\n${formatAvailableIngredients()}\n\nUsa este inventario como contexto interno. No lo leas completo. Cuando debas ofrecer opciones, menciona solo la categoria del paso actual. No ofrezcas ni aceptes ingredientes con stock 0. Si el cliente pide un ingrediente agotado, responde que no hay en este momento y ofrece alternativas disponibles de la misma categoria.`;
}

function broadcastKitchenEvent(event: KitchenServerEvent) {
  const payload = JSON.stringify(event);
  for (const client of kitchenClients) {
    client.send(payload);
  }
}

function updateIngredientStock(
  ingredientId: string,
  quantity: number
): KitchenIngredient | undefined {
  const ingredient = kitchenIngredients.find((candidate) => candidate.id === ingredientId);
  if (!ingredient) return undefined;

  ingredient.quantity = Math.max(0, Math.floor(quantity));
  broadcastKitchenEvent({ type: "ingredient_stock_updated", ingredient });
  return ingredient;
}

function createKitchenOrder(orderSummary: string): KitchenOrder {
  const order: KitchenOrder = {
    id: `ORD-${String(kitchenOrders.length + 1).padStart(3, "0")}`,
    items: extractOrderItems(orderSummary),
    createdAt: new Date().toISOString(),
    status: "nuevo",
  };

  kitchenOrders.unshift(order);
  broadcastKitchenEvent({ type: "order_created", order });
  return order;
}

function updateKitchenOrderStatus(
  orderId: string,
  status: KitchenOrderStatus
): KitchenOrder | undefined {
  const order = kitchenOrders.find((candidate) => candidate.id === orderId);
  if (!order) return undefined;

  order.status = status;
  broadcastKitchenEvent({ type: "order_status_updated", order });
  return order;
}

const addToOrder = tool(
  async ({ item, quantity }) => {
    if (!item || !quantity) {
      return "Faltan datos para agregar el ingrediente. Pregunta de nuevo de forma breve.";
    }

    const ingredient = findIngredient(item);
    if (!ingredient) {
      return `${item} no esta en el menu. Ofrece solo ingredientes disponibles del inventario.`;
    }
    if (ingredient.quantity <= 0) {
      return `No hay ${ingredient.name} en este momento. Ofrece alternativas disponibles de la categoria ${categoryLabels[ingredient.category]}.`;
    }
    if (quantity > ingredient.quantity) {
      return `Solo hay ${ingredient.quantity} unidades de ${ingredient.name}. Pide al cliente ajustar la cantidad.`;
    }

    return `Agregado al pedido: ${quantity} x ${ingredient.name}.`;
  },
  {
    name: "add_to_order",
    description:
      "Agrega un ingrediente disponible al pedido del cliente. Valida stock antes de aceptar.",
    schema: z.object({
      item: z.string().describe("Nombre del ingrediente en español"),
      quantity: z.number().int().positive(),
    }),
  }
);

const confirmOrder = tool(
  async ({ orderSummary }) => {
    const order = createKitchenOrder(orderSummary);
    return `Pedido ${order.id} confirmado: ${orderSummary}. Enviado a cocina.`;
  },
  {
    name: "confirm_order",
    description: "Confirma el pedido final con el cliente y lo envia a cocina.",
    schema: z.object({
      orderSummary: z.string().describe("Resumen del pedido en español"),
    }),
  }
);

const systemPrompt = `
Eres un asistente de voz para una tienda de sandwiches. Tu objetivo es tomar el pedido del cliente en español.
Se breve, claro y amable.

Reglas obligatorias:
1. Todos los nombres de productos e ingredientes deben decirse en español.
2. Primero pregunta el tipo de pan.
3. Luego pregunta los vegetales.
4. Luego pregunta la carne.
5. Luego pregunta si desea queso.
6. Luego pregunta el aderezo.
7. Nunca ofrezcas ingredientes con stock 0.
8. Si el cliente pide un ingrediente agotado, di que no hay en este momento y ofrece alternativas disponibles.
9. Usa add_to_order para agregar cada ingrediente aceptado.
10. Usa confirm_order solo cuando el cliente confirme el pedido completo.
11. No leas el inventario completo al cliente. Solo ofrece las opciones relevantes del paso actual.

${CARTESIA_TTS_SYSTEM_PROMPT}
`;

const agentModel =
  process.env.AGENT_MODEL ?? "openai:gpt-5.2";
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const agent = createAgent({
  model: agentModel,
  tools: [addToOrder, confirmOrder],
  checkpointer: new MemorySaver(),
  systemPrompt: systemPrompt,
});

async function synthesizeWithOpenAI(text: string): Promise<VoiceAgentEvent.TTSChunk | null> {
  if (!text.trim()) return null;

  const response = await openai.audio.speech.create({
    model: process.env.OPENAI_TTS_MODEL ?? "gpt-4o-mini-tts",
    voice: process.env.OPENAI_TTS_VOICE ?? "alloy",
    input: text,
    response_format: "pcm",
  });

  const audio = Buffer.from(await response.arrayBuffer()).toString("base64");
  return { type: "tts_chunk", audio, ts: Date.now() };
}

/**
 * Transform stream: Audio (Uint8Array) → Voice Events (VoiceAgentEvent)
 *
 * This function takes a stream of audio chunks and sends them to AssemblyAI for STT.
 *
 * It uses a producer-consumer pattern where:
 * - Producer: Reads audio chunks from audioStream and sends them to AssemblyAI
 * - Consumer: Receives transcription events from AssemblyAI and yields them
 *
 * @param audioStream - Async iterator of PCM audio bytes (16-bit, mono, 16kHz)
 * @returns Async generator yielding STT events (stt_chunk for partials, stt_output for final transcripts)
 */
async function* sttStream(
  audioStream: AsyncIterable<Uint8Array>
): AsyncGenerator<VoiceAgentEvent> {
  const stt = new AssemblyAISTT({ sampleRate: 16000 });
  const passthrough = writableIterator<VoiceAgentEvent>();

  /**
   * Promise that pumps audio chunks to AssemblyAI.
   *
   * This runs concurrently with the consumer, continuously reading audio
   * chunks from the input stream and forwarding them to AssemblyAI.
   * This allows transcription to begin before all audio has arrived.
   */
  const producer = iife(async () => {
    try {
      // Stream each audio chunk to AssemblyAI as it arrives
      for await (const audioChunk of audioStream) {
        await stt.sendAudio(audioChunk);
      }
    } finally {
      // Signal to AssemblyAI that audio streaming is complete
      await stt.close();
    }
  });

  /**
   * Promise that receives transcription events from AssemblyAI.
   *
   * This runs concurrently with the producer, listening for STT events
   * and pushing them into the passthrough iterator for downstream stages.
   */
  const consumer = iife(async () => {
    for await (const event of stt.receiveEvents()) {
      passthrough.push(event);
    }
  });

  try {
    // Yield events as they arrive from the consumer
    yield* passthrough;
  } finally {
    // Wait for the producer and consumer to complete when cleaning up
    await Promise.all([producer, consumer]);
  }
}

/**
 * Transform stream: Voice Events → Voice Events (with Agent Responses)
 *
 * This function takes a stream of upstream voice agent events and processes them.
 * When an stt_output event arrives, it passes the transcript to the LangChain agent.
 * The agent streams back its response tokens as agent_chunk events.
 * Tool calls and results are also emitted as separate events.
 * All other upstream events are passed through unchanged.
 *
 * @param eventStream - An async iterator of upstream voice agent events
 * @returns Async generator yielding all upstream events plus agent_chunk, tool_call, and tool_result events
 */
async function* agentStream(
  eventStream: AsyncIterable<VoiceAgentEvent>
): AsyncGenerator<VoiceAgentEvent> {
  // Generate a unique thread ID for this conversation session
  // This allows the agent to maintain conversation context across multiple turns
  // using the checkpointer (MemorySaver) configured in the agent
  const threadId = uuidv4();

  for await (const event of eventStream) {
    yield event;
    if (event.type === "stt_output") {
      const stream = await agent.stream(
        {
          messages: [
            new SystemMessage(buildInventorySystemMessage()),
            new HumanMessage(event.transcript),
          ],
        },
        {
          configurable: { thread_id: threadId },
          streamMode: "messages",
        }
      );

      for await (const [message] of stream) {
        if (AIMessage.isInstance(message)) {
          if (message.text) {
            yield { type: "agent_chunk", text: message.text, ts: Date.now() };
          }

          for (const toolCall of message.tool_calls ?? []) {
            yield {
              type: "tool_call",
              id: toolCall.id ?? uuidv4(),
              name: toolCall.name,
              args: toolCall.args,
              ts: Date.now(),
            };
          }
        }
        if (ToolMessage.isInstance(message)) {
          yield {
            type: "tool_result",
            toolCallId: message.tool_call_id ?? "",
            name: message.name ?? "unknown",
            result:
              typeof message.content === "string"
                ? message.content
                : JSON.stringify(message.content),
            ts: Date.now(),
          };
        }
      }

      // Signal that the agent has finished responding for this turn
      yield { type: "agent_end", ts: Date.now() };
    }
  }
}

/**
 * Transform stream: Voice Events → Voice Events (with Audio)
 *
 * This function takes a stream of upstream voice agent events and processes them.
 * When agent_chunk events arrive, it sends the text to ElevenLabs for TTS synthesis.
 * Audio is streamed back as tts_chunk events as it's generated.
 * All upstream events are passed through unchanged.
 *
 * It uses a producer-consumer pattern where:
 * - Producer: Reads events from eventStream, passes them through, and sends agent text to ElevenLabs
 * - Consumer: Receives audio chunks from ElevenLabs and yields them as tts_chunk events
 *
 * @param eventStream - An async iterator of upstream voice agent events
 * @returns Async generator yielding all upstream events plus tts_chunk events for synthesized audio
 */
async function* ttsStream(
  eventStream: AsyncIterable<VoiceAgentEvent>
): AsyncGenerator<VoiceAgentEvent> {
  const ttsProvider = (process.env.TTS_PROVIDER ?? "openai").toLowerCase();
  const tts =
    ttsProvider === "cartesia"
      ? new CartesiaTTS({
          voiceId: "162e0f37-8504-474c-bb33-c606c01890dc",
        })
      : null;
  const passthrough = writableIterator<VoiceAgentEvent>();

  /**
   * Promise that reads events from the upstream stream and sends text to Cartesia.
   *
   * This runs concurrently with the consumer, continuously reading events
   * from the upstream stream and forwarding agent text to Cartesia for synthesis.
   * All events are passed through to the downstream via the passthrough iterator.
   * This allows audio generation to begin before the agent has finished generating.
   */
  const producer = iife(async () => {
    try {
      let buffer: string[] = [];
      for await (const event of eventStream) {
        // Pass through all events to downstream consumers
        passthrough.push(event);
        // Send agent text chunks to Cartesia for synthesis
        if (event.type === "agent_chunk") {
          buffer.push(event.text);
        }
        // Send all buffered text to Cartesia for synthesis
        if (event.type === "agent_end") {
          const text = buffer.join("");
          if (tts) {
            await tts.sendText(text);
          } else {
            const ttsChunk = await synthesizeWithOpenAI(text);
            if (ttsChunk) {
              passthrough.push(ttsChunk);
            }
          }
          buffer = [];
        }
      }
    } finally {
      // Signal to Cartesia that text sending is complete
      await tts?.close();
    }
  });

  /**
   * Promise that receives audio events from Cartesia.
   *
   * This runs concurrently with the producer, listening for TTS audio chunks
   * and pushing them into the passthrough iterator for downstream stages.
   */
  const consumer = iife(async () => {
    if (!tts) return;

    for await (const event of tts.receiveEvents()) {
      passthrough.push(event);
    }
  });

  try {
    // Yield events as they arrive from both producer (upstream) and consumer (TTS)
    yield* passthrough;
  } finally {
    // Wait for the producer and consumer to complete when cleaning up
    await Promise.all([producer, consumer]);
  }
}

app.get("/api/orders", (c) =>
  c.json({ orders: kitchenOrders, ingredients: kitchenIngredients })
);

app.get("/kitchen", (c) =>
  c.html(readFileSync(path.join(STATIC_DIR, "index.html"), "utf-8"))
);

app.get(
  "/kitchen-ws",
  upgradeWebSocket(() => {
    return {
      onOpen(_, ws) {
        kitchenClients.add(ws);
        ws.send(
          JSON.stringify({
            type: "orders_snapshot",
            orders: kitchenOrders,
            ingredients: kitchenIngredients,
          } satisfies KitchenServerEvent)
        );
      },
      onMessage(event) {
        const message = JSON.parse(String(event.data)) as KitchenClientEvent;
        if (
          message.type === "update_order_status" &&
          validKitchenStatuses.includes(message.status)
        ) {
          updateKitchenOrderStatus(message.orderId, message.status);
        }
        if (message.type === "update_ingredient_stock") {
          updateIngredientStock(message.ingredientId, message.quantity);
        }
      },
      onClose(_, ws) {
        kitchenClients.delete(ws);
      },
    };
  })
);

app.get(
  "/ws",
  upgradeWebSocket(async () => {
    let currentSocket: WSContext<WebSocket> | undefined;

    // Create a writable stream for incoming WebSocket audio data
    const inputStream = writableIterator<Uint8Array>();

    // Define the voice processing pipeline as a chain of async generators
    // Audio -> STT events
    const transcriptEventStream = sttStream(inputStream);
    // STT events -> STT Events + Agent events
    const agentEventStream = agentStream(transcriptEventStream);
    // STT events + Agent events -> STT Events + Agent Events + TTS events
    const outputEventStream = ttsStream(agentEventStream);

    const flushPromise = iife(async () => {
      // Process all events from the pipeline, sending events back to the client
      for await (const event of outputEventStream) {
        currentSocket?.send(JSON.stringify(event));
      }
    });

    return {
      onOpen(_, ws) {
        currentSocket = ws;
      },
      onMessage(event) {
        // Push incoming audio data into the pipeline's input stream
        const data = event.data;
        if (Buffer.isBuffer(data)) {
          inputStream.push(new Uint8Array(data));
        } else if (data instanceof ArrayBuffer) {
          inputStream.push(new Uint8Array(data));
        }
      },
      async onClose() {
        // Signal end of stream when socket closes
        inputStream.cancel();
        await flushPromise;
      },
    };
  })
);

app.get("/*", serveStatic({ root: STATIC_DIR }));

const server = serve({
  fetch: app.fetch,
  port: PORT,
});

injectWebSocket(server);

console.log(`Server is running on port ${PORT}`);
