import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DynamoDbStreamRecord, terminalTransitionFrom } from './job-terminal-stream.js';

/**
 * Keeps the jobs table stream filters in infrastructure/aws/lambda.tf (the
 * `job_failures` event source mapping) and the handler's own test
 * (`terminalTransitionFrom`) from drifting apart (#120, #132). The filter
 * patterns are read from the Terraform file, turned into JSON and evaluated
 * with the subset of Lambda event filtering they use.
 */

const LAMBDA_TF = resolve(import.meta.dirname, '../../../../infrastructure/aws/lambda.tf');

type Pattern = Record<string, unknown>;

/** The `pattern = jsonencode({...})` bodies inside the job_failures mapping. */
function jobFailuresPatterns(source: string): Pattern[] {
  const start = source.indexOf('resource "aws_lambda_event_source_mapping" "job_failures"');
  if (start < 0) throw new Error('job_failures mapping not found in lambda.tf');
  const next = source.indexOf('\nresource ', start + 1);
  const block = source.slice(start, next < 0 ? undefined : next);
  const patterns: Pattern[] = [];
  const marker = 'jsonencode(';
  let at = block.indexOf(marker);
  while (at >= 0) {
    const open = at + marker.length;
    let depth = 0;
    let end = open;
    for (; end < block.length; end += 1) {
      const char = block[end];
      if (char === '{') depth += 1;
      if (char === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    patterns.push(hclObjectToJson(block.slice(open, end + 1)));
    at = block.indexOf(marker, end);
  }
  return patterns;
}

/** Enough HCL-to-JSON for literal objects, lists, strings and booleans. */
function hclObjectToJson(hcl: string): Pattern {
  const json = hcl
    // `key =` or `"key" =` becomes `"key":`.
    .replace(/(^|[{\s,])("?)([A-Za-z_][\w-]*)\2\s*=/g, '$1"$3":')
    // Entries on separate lines need commas.
    .replace(/([\]}"\w])(\s*\n\s*)(?=")/g, '$1,$2');
  return JSON.parse(json) as Pattern;
}

/** Lambda event filtering, for the operators the mapping uses. */
function matches(pattern: unknown, value: unknown): boolean {
  if (Array.isArray(pattern)) {
    return pattern.some((rule) => {
      if (rule && typeof rule === 'object') {
        const operator = rule as Record<string, unknown>;
        if ('exists' in operator) return (value !== undefined) === operator['exists'];
        if ('anything-but' in operator) {
          return (
            value !== undefined && !(operator['anything-but'] as unknown[]).includes(value)
          );
        }
        throw new Error(`Unsupported filter operator ${JSON.stringify(rule)}`);
      }
      return rule === value;
    });
  }
  if (pattern && typeof pattern === 'object') {
    // A missing field matches only `exists: false`, which the arrays handle.
    const object = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    return Object.entries(pattern).every(([key, rule]) => matches(rule, object[key]));
  }
  throw new Error(`Unsupported filter pattern ${JSON.stringify(pattern)}`);
}

function record(
  eventName: string,
  oldStatus: string,
  newStatus: string,
  ownerSub: boolean
): DynamoDbStreamRecord {
  const id = 'a'.repeat(32);
  return {
    eventSource: 'aws:dynamodb',
    eventName,
    dynamodb: {
      SequenceNumber: '1',
      Keys: { id: { S: id } },
      NewImage: {
        id: { S: id },
        status: { S: newStatus },
        ...(ownerSub ? { ownerSub: { S: 'sub-owner' } } : {}),
      },
      OldImage: {
        id: { S: id },
        status: { S: oldStatus },
        ...(ownerSub ? { ownerSub: { S: 'sub-owner' } } : {}),
      },
    },
  };
}

const STATUSES = [
  'queued',
  'dispatched',
  'running',
  'generating',
  'uploading',
  'completed',
  'failed',
];

describe('jobs table stream filters (lambda.tf) and the handler agree', () => {
  const patterns = jobFailuresPatterns(readFileSync(LAMBDA_TF, 'utf8'));

  it('reads both filters from lambda.tf', () => {
    expect(patterns).toHaveLength(2);
  });

  it('pass exactly the transitions the handler acts on', () => {
    const disagreements: string[] = [];
    for (const eventName of ['INSERT', 'MODIFY', 'REMOVE']) {
      for (const oldStatus of STATUSES) {
        for (const newStatus of STATUSES) {
          for (const ownerSub of [true, false]) {
            const streamRecord = record(eventName, oldStatus, newStatus, ownerSub);
            const passed = patterns.some((pattern) => matches(pattern, streamRecord));
            const transition = terminalTransitionFrom(streamRecord);
            // The filters also drop anonymous completions, which the
            // notifier would skip anyway ('anonymous'); failures always pass.
            const expected =
              transition !== null && (transition.status === 'failed' || ownerSub);
            if (passed !== expected) {
              disagreements.push(
                `${eventName} ${oldStatus} -> ${newStatus} ownerSub=${ownerSub}: ` +
                  `filter ${passed}, handler ${expected}`
              );
            }
          }
        }
      }
    }
    expect(disagreements).toEqual([]);
  });
});
