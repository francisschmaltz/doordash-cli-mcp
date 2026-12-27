import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  RESPONSE_SCHEMA,
  RESPONSE_SCHEMA_VERSION,
  contracts,
  errorEnvelope,
  projectWithContract,
  toToolResult
} from "../src/response-contract.js";

const fixtures = new Map([
  [
    contracts.credentials,
    {
      configured: true,
      authenticated: true,
      expires_at: "2026-10-03T02:00:00.000Z",
      message: "DoorDash authentication is valid."
    }
  ],
  [contracts.addresses, { addresses: [] }],
  [contracts.addressUpdate, { success: true, address_id: "address-1" }],
  [contracts.groceryList, { items: [] }],
  [contracts.itemSearch, { results: {} }],
  [contracts.storeSearch, { stores: [] }],
  [contracts.itemDetails, { item_id: "item-1", name: "Item" }],
  [contracts.menu, { menu_id: "menu-1", items: [] }],
  [contracts.storeDetails, { store_id: "store-1", name: "Store" }],
  [
    contracts.cart,
    {
      success: true,
      cart_uuid: "cart-1",
      cart: { id: "cart-1", items: [] }
    }
  ],
  [contracts.cartList, { carts: [] }],
  [contracts.cartMutation, { success: true, cart_uuid: "cart-1" }],
  [
    contracts.checkoutLink,
    {
      cart_uuid: "cart-1",
      checkout_url: "https://www.doordash.test/checkout/cart-1"
    }
  ],
  [contracts.orderList, { orders: [], page_full: false }],
  [
    contracts.orderPreview,
    {
      success: true,
      cart_uuid: "cart-1",
      mcp_preview_token: "preview-token",
      mcp_preview_options: {
        fulfillment: "delivery",
        priority: false,
        apply_credits: true
      },
      quote: {
        delivery_address: {
          printable_address: "123 Main St"
        },
        total_before_tip: {
          unit_amount: 1000,
          display_string: "$10.00"
        },
        store_order_cart: {
          is_consumer_pickup: false,
          orders: []
        }
      }
    }
  ],
  [
    contracts.receipt,
    {
      order_uuid: "order-1",
      items: [],
      total: { unit_amount: 1000 }
    }
  ],
  [
    contracts.reorder,
    {
      success: true,
      cart_uuid: "cart-1",
      cart: { id: "cart-1", items: [] }
    }
  ],
  [contracts.orderStatus, { order_uuid: "order-1", status: "pending" }],
  [contracts.paymentMethods, { cards: [] }],
  [
    contracts.orderSubmit,
    {
      submitted: { order_uuid: "order-1" },
      preview: {
        cart_uuid: "cart-1",
        quote: {
          total_before_tip: {
            unit_amount: 1000,
            display_string: "$10.00"
          },
          store_order_cart: { orders: [] }
        }
      },
      finalStatus: { order_uuid: "order-1", status: "successful" },
      orderUuid: "order-1",
      terminalStatus: "successful",
      tipCents: 200,
      payment: {
        type: "card",
        brand: "Visa",
        last4: "4242"
      }
    }
  ],
  [contracts.orderSubmitAccepted, { order_uuid: "order-1" }]
]);

test("every response contract validates its compact success response", () => {
  const kindsWithoutCards = new Set([
    "credential_status", "address_list", "address_update", "cart_mutation", "payment_methods"
  ]);
  for (const contract of new Set(Object.values(contracts))) {
    assert.equal(
      fixtures.has(contract),
      true,
      `missing fixture for ${contract.kind}`
    );

    const projected = projectWithContract(contract, fixtures.get(contract));
    assert.equal(projected.schema, RESPONSE_SCHEMA);
    assert.equal(projected.version, RESPONSE_SCHEMA_VERSION);
    assert.equal(projected.kind, contract.kind);
    assert.deepEqual(contract.successSchema.parse(projected), projected);
    assert.deepEqual(contract.outputSchema.parse(projected), projected);

    const result = toToolResult(projected);
    assert.equal(result.content.length, 2);
    assert.equal(result.content[0].type, "text");
    assert.match(result.content[0].text, /\S/);
    assert.equal(result.content[1].type, "text");
    assert.deepEqual(JSON.parse(result.content[1].text), result.structuredContent);
    assert.deepEqual(contract.outputSchema.parse(result.structuredContent), result.structuredContent);
    const { ios_recap_id, ...originalPayload } = result.structuredContent;
    assert.deepEqual(originalPayload, projected);
    if (kindsWithoutCards.has(contract.kind)) {
      assert.equal(ios_recap_id, undefined, contract.kind);
    } else {
      assert.match(ios_recap_id, /^[0-9a-f]{12}$/, contract.kind);
      assert.notEqual(ios_recap_id, toToolResult(projected).structuredContent.ios_recap_id);
    }
    assert.equal("isError" in result, false);
  }
});

test("typed projections preserve semantic upstream failures before shape validation", () => {
  for (const contract of new Set(Object.values(contracts))) {
    let error;
    try {
      projectWithContract(contract, {
        success: false,
        menu_id: "",
        error_reason: "TEMPORARY_UPSTREAM_FAILURE",
        message: "Please try again."
      });
    } catch (caught) {
      error = caught;
    }

    assert.ok(error, `expected ${contract.kind} to reject success:false`);
    assert.equal(error.name, "DoorDashOperationError");
    assert.equal(error.message, "Please try again.");
    const failure = errorEnvelope(contract, error);
    assert.equal(failure.error.code, "TEMPORARY_UPSTREAM_FAILURE");
    assert.equal(failure.error.message, "Please try again.");
    assert.equal(failure.error.retryable, false);
  }
});

test("errors are readable and include JSON for clients that ignore structuredContent", () => {
  for (const contract of new Set(Object.values(contracts))) {
    const failure = errorEnvelope(contract, new Error("Upstream exploded."));
    assert.equal(failure.schema, RESPONSE_SCHEMA);
    assert.equal(failure.version, RESPONSE_SCHEMA_VERSION);
    assert.equal(failure.kind, contract.kind);
    assert.equal(Object.hasOwn(failure, "data"), false);
    assert.equal(failure.error.message, "Upstream exploded.");
    assert.equal(failure.error.retryable, false);
    assert.deepEqual(contract.outputSchema.parse(failure), failure);

    const result = toToolResult(failure);
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, failure);
    assert.equal(result.content.length, 2);
    assert.equal(result.content[0].type, "text");
    assert.match(result.content[0].text, /Upstream exploded\./);
    assert.equal(result.content[1].type, "text");
    assert.deepEqual(JSON.parse(result.content[1].text), failure);
  }
});

test("order problems and explicitly failed results omit recap IDs", () => {
  for (const status of ["failed", "order_declined", "cancelled", "not_found", "action_required"]) {
    const projected = projectWithContract(contracts.orderStatus, { order_uuid: "order-1", status });
    assert.deepEqual(toToolResult(projected).structuredContent, projected);
  }

  const projected = projectWithContract(contracts.storeSearch, { stores: [] });
  const result = toToolResult(projected, { isError: true });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, projected);
});

test("mutation errors are non-retryable unless a contract explicitly says otherwise", () => {
  for (const contract of [
    contracts.addressUpdate,
    contracts.cartMutation,
    contracts.reorder,
    contracts.orderSubmit
  ]) {
    const failure = errorEnvelope(
      contract,
      new Error("Temporary upstream failure.")
    );

    assert.equal(failure.error.retryable, false);
    assert.deepEqual(contract.outputSchema.parse(failure), failure);
  }
});

test("warnings are visible in the first content block", () => {
  const projected = projectWithContract(contracts.cart, {
    success: true,
    cart_uuid: "cart-1",
    warning: "One item may have changed price.",
    cart: {
      id: "cart-1",
      items: []
    }
  });

  assert.deepEqual(projected.warnings, [
    "One item may have changed price."
  ]);
  assert.match(
    toToolResult(projected).content[0].text,
    /One item may have changed price\./
  );
});

test("recovery instructions contain executable tool arguments", () => {
  const error = new Error("Another cart is already active.");
  error.code = "ACTIVE_CART_EXISTS";
  error.details = {
    cart_uuid: "cart-9"
  };

  const failure = errorEnvelope(contracts.cart, error);

  assert.deepEqual(failure.error, {
    code: "ACTIVE_CART_EXISTS",
    message: "Another cart is already active.",
    retryable: false,
    recovery_tool: "show_cart",
    recovery_arguments: {
      cart_uuid: "cart-9"
    }
  });
  assert.deepEqual(contracts.cart.outputSchema.parse(failure), failure);
  assert.match(
    toToolResult(failure).content[0].text,
    /For cart-only inspection, find the tool identified by recovery_tool in the current tool definitions and call it once with \{"cart_uuid":"cart-9"\}\./
  );
});

test("checkout summaries preserve work payment and PIN requirements", () => {
  const preview = projectWithContract(contracts.orderPreview, fixtures.get(contracts.orderPreview));
  preview.submit_context.budget_id = "budget-work";
  preview.submit_context.pin_handoff_required = true;
  const summary = toToolResult(preview).content[0].text;
  assert.match(summary, /payment_confirmation: \{type: "work_budget", name\}/);
  assert.match(summary, /copy work_benefits.team_id/);
  assert.match(summary, /pin_handoff_acknowledged: true/);
  assert.doesNotMatch(summary, /list_payment_methods|account_default/);
});

test("payment listings report whether DoorDash identified a unique default card", () => {
  for (const cards of [
    [],
    [{ brand: "Visa", last4: "4242", is_default: false }],
    [
      { brand: "Visa", last4: "4242", is_default: true },
      { brand: "Mastercard", last4: "5678", is_default: true }
    ]
  ]) {
    const payments = projectWithContract(contracts.paymentMethods, { cards });
    const message = toToolResult(payments).content[0].text;
    assert.match(message, /No unique default card was identified/);
    assert.doesNotMatch(message, /create_checkout_link|account_default|payment_confirmation/);
  }

  const payments = projectWithContract(contracts.paymentMethods, {
    cards: [{ brand: "Visa", last4: "4242", is_default: true }]
  });
  const message = toToolResult(payments).content[0].text;
  assert.match(message, /Default: Visa ending in 4242/);
  assert.doesNotMatch(message, /order_submit|payment_confirmation/);
});

test("documented JSON responses parse and match their advertised contracts", async () => {
  const markdown = await readFile(
    new URL("../docs/mcp-response-examples.md", import.meta.url),
    "utf8"
  );
  const blocks = [
    ...markdown.matchAll(/```json\n([\s\S]*?)\n```/g)
  ].map((match) => JSON.parse(match[1]));

  const examples = blocks.filter(
    (example) =>
      Array.isArray(example?.content) &&
      example?.structuredContent &&
      typeof example.structuredContent === "object"
  );

  assert.ok(examples.length > 0, "documentation has no full MCP responses");
  for (const example of examples) {
    const structured = example.structuredContent;
    const contract = Object.values(contracts).find(
      (candidate) => candidate.kind === structured.kind
    );
    assert.ok(
      contract,
      `unknown documented kind ${structured.kind}`
    );

    assert.equal(structured.schema, RESPONSE_SCHEMA);
    assert.equal(structured.version, RESPONSE_SCHEMA_VERSION);
    assert.equal(example.content[0]?.type, "text");
    assert.match(example.content[0]?.text || "", /\S/);

    if (structured.error) {
      assert.equal(example.isError, true);
      assert.equal(example.content.length, 2);
      assert.equal(example.content[1]?.type, "text");
      assert.deepEqual(JSON.parse(example.content[1].text), structured);
      assert.equal(typeof structured.error.code, "string");
      assert.equal(typeof structured.error.message, "string");
      assert.deepEqual(contract.outputSchema.parse(structured), structured);
      continue;
    }

    assert.deepEqual(contract.outputSchema.parse(structured), structured);
    assert.equal(example.content.length, 2);
    assert.equal(example.content[1]?.type, "text");
    assert.deepEqual(JSON.parse(example.content[1].text), structured);
  }
});
