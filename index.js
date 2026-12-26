import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { audioTool } from './src/read-audio.js';

export const inject = ['tools', 'attachments', 'workingDirectory', 'fs'];

export function apply(ctx) {
  // The registry owns disposal and exposes the same tool under native and PTC roots.
  ctx.tools.register(defineTool(audioTool(ctx, createUserMessage)));
}
