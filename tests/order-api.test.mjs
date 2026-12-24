import test from 'node:test';
import assert from 'node:assert/strict';
import { priceOrder, upiLink, UPI_ID_RE, SERVICE_TYPES, validateServiceRequest } from '../netlify/functions/order-api.mjs';

const menu = [
  { id: '1', name: 'Biryani', price: 249, available: true },
  { id: '2', name: 'Sold out dish', price: 100, available: false },
  { id: '3', name: 'Cold drink', price: 49.5, available: true },
];

test('server recomputes total from menu prices, ignoring client prices', () => {
  const { items, total } = priceOrder(menu, [{ id: '1', qty: 2, price: 1 }, { id: '3', qty: 1 }]);
  assert.equal(total, 547.5);
  assert.equal(items[0].line_total, 498);
});

test('sold-out, unknown and bad quantities are rejected', () => {
  assert.throws(() => priceOrder(menu, [{ id: '2', qty: 1 }]));
  assert.throws(() => priceOrder(menu, [{ id: 'nope', qty: 1 }]));
  assert.throws(() => priceOrder(menu, [{ id: '1', qty: 0 }]));
  assert.throws(() => priceOrder(menu, []));
});

test('UPI link carries restaurant VPA and exact amount', () => {
  const link = upiLink({ upiId: 'cafe@okhdfcbank', name: 'Test Cafe', amount: 547.5, note: 'Order ABC' });
  assert.match(link, /^upi:\/\/pay\?/);
  const p = new URLSearchParams(link.split('?')[1]);
  assert.equal(p.get('pa'), 'cafe@okhdfcbank');
  assert.equal(p.get('am'), '547.50');
  assert.equal(p.get('cu'), 'INR');
  assert.ok(UPI_ID_RE.test('restaurant.name-1@okaxis'));
  assert.ok(!UPI_ID_RE.test('not-a-upi-id'));
});

test('service request validation trims and caps the table number', () => {
  assert.deepEqual(SERVICE_TYPES, ['waiter', 'bill', 'water', 'clean', 'menu']);
  assert.deepEqual(validateServiceRequest('waiter', ' 5 '), { request_type: 'waiter', table_no: '5' });
  assert.equal(validateServiceRequest('bill', 'x'.repeat(40)).table_no.length, 30);
  for (const type of SERVICE_TYPES) assert.equal(validateServiceRequest(type, 'T1').request_type, type);
});

test('service request validation rejects bad type and empty table', () => {
  assert.throws(() => validateServiceRequest('chef', '5'),
    e => e.status === 400 && e.message === 'Choose a service request');
  assert.throws(() => validateServiceRequest(undefined, '5'),
    e => e.status === 400 && e.message === 'Choose a service request');
  assert.throws(() => validateServiceRequest('water', '   '),
    e => e.status === 400 && e.message === 'Enter your table number');
  assert.throws(() => validateServiceRequest('water', undefined),
    e => e.status === 400 && e.message === 'Enter your table number');
});
