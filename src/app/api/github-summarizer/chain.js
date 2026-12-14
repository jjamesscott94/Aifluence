import { ChatOpenAI } from "@langchain/openai";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { RunnableSequence } from "@langchain/core/runnables";
import { z } from "zod";
import { MAX_README_BYTES, truncateUtf8 } from "../../lib/githubUtils";

const MAX_OUTPUT_TOKENS = 512;
const MODEL_TIMEOUT_MS = 30_000;
const MODEL_MAX_RETRIES = 1;

export async function summarizeReadme(readmeContent) {
  const responseSchema = z.object({
    summary: z.string().describe("A concise summary of the GitHub repository"),
    cool_facts: z.array(z.string()).describe("A list of 2 interesting facts about the repository"),
  });

  const model = new ChatOpenAI({
    temperature: 0,
    maxTokens: MAX_OUTPUT_TOKENS,
    timeout: MODEL_TIMEOUT_MS,
    maxRetries: MODEL_MAX_RETRIES,
  }).withStructuredOutput(responseSchema);

  const prompt = ChatPromptTemplate.fromTemplate(`
Summarize this github repository from this readme file content:

{readmeContent}

Provide your response with a summary and 2 cool facts about the repository.
`);

  const chain = RunnableSequence.from([prompt, model]);

  const result = await chain.invoke({
    readmeContent: truncateUtf8(String(readmeContent ?? ""), MAX_README_BYTES),
  });
  return result;
}
