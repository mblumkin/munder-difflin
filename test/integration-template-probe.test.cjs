'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { INTEGRATION_TEMPLATES, probeQueryFor } = require('./load-ts.cjs')('src/shared/integrations.ts');

const base = 'https://api.linear.app/graphql';
const probe = (baseUrl) => probeQueryFor(INTEGRATION_TEMPLATES, { kind: 'custom-rest', baseUrl });

test('legacy Linear records use the viewer query with either spelling of the endpoint', () => {
  for (const url of [base, base + '/']) assert.equal(probe(url), 'query { viewer { id } }');
});

test('distinct legacy endpoints do not inherit the Linear query', () => {
  for (const url of ['https://example.com/graphql/', base + '/other/', base + '//', base + '?next=/', base + '#/']) {
    assert.equal(probe(url), '', url);
  }
});
