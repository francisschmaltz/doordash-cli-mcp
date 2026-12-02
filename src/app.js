import { requireBearerAuth } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import express from "express";
import {
  createHash,
  createHmac,
  timingSafeEqual
} from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";

import { ActivityLog } from "./activity-log.js";
import { DoorDashCredentialManager, RENEWAL_INSTRUCTIONS } from "./doordash-credentials.js";
import { createAdminAuth } from "./admin-auth.js";
import { createTokenVerifier } from "./auth.js";
import { createBrowserSignIn } from "./browser-sign-in.js";
import {
  addCartItemsArgs,
  checkoutLinkArgs,
  findItemsArgs,
  itemDetailsArgs,
  listAddressesArgs,
  listCartsArgs,
  listOrdersArgs,
  listPaymentMethodsArgs,
  menuArgs,
  orderStatusArgs,
  previewOrderArgs,
  receiptArgs,
  removeCartItemArgs,
  restaurantItemDetailsArgs,
  reorderArgs,
  showCartArgs,
  storeDetailsArgs,
  submitOrderArgs
} from "./command-args.js";
import {
  DoorDashCliError,
  buildCliArguments,
  extractCliStructuredContent,
  runDoorDashCli
} from "./dd-cli.js";
import {
  contractForCommand,
  contracts,
  createToolNameGuidance,
  classifyOrderStatus,
  normalizeOrderStatusData,
  errorEnvelope,
  normalizeModifierGroupsForResolution,
  projectWithContract,
  toToolResult
} from "./response-contract.js";
import {
  resolveModifierSelections
} from "./modifier-resolution.js";
import { registerDoorDashTools } from "./tools.js";

const SOURCE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(SOURCE_DIR, "..", "public");
const LOGIN_PATH = path.join(PUBLIC_DIR, "login.html");
const LOGIN_SCRIPT_PATH = path.join(PUBLIC_DIR, "login.js");
const STYLES_PATH = path.join(PUBLIC_DIR, "styles.css");
const SERVER_VERSION = "0.6.0";


function safeErrorResult(error) {
  const details =
    error instanceof DoorDashCliError
      ? error.details
      : {};
  return {
    error: error instanceof Error ? error.message : String(error),
    ...details
  };
}

function toolError(error, contract) {
  if (error?.details?.requiresCredentialRenewal && error.details.code !== "DOORDASH_AUTH_REQUIRED") {
    error = new DoorDashCliError(`${error.message} ${RENEWAL_INSTRUCTIONS}`, error.details);
  }
  return toToolResult(errorEnvelope(contract, error), { isError: true });
}

function stoppedBeforeCredentialExecution(error) {
  return error?.details?.code === "DOORDASH_AUTH_REQUIRED" && error.details.commandStarted === false;
}

function normalizedAddress(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/,\s*usa$/, "")
    .replace(/\s+/g, " ");
}

function normalizedTimestamp(value) {
  if (!value) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : String(value);
}

function normalizedBudgetName(value) {
  return value ? String(value).trim().toLowerCase() : null;
}

function sortedJson(values) {
  return values.sort((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right))
  );
}

function confirmedOptionState(options = []) {
  return sortedJson(
    options.map((option) => ({
      option_id: option.option_id || null,
      group_name: option.group_name || null,
      option_name: option.option_name || null,
      quantity: option.quantity ?? null,
      price: option.price ?? null,
      options: confirmedOptionState(option.options || [])
    }))
  );
}

function confirmedItemState(item) {
  return {
    item_id: item.item_id || null,
    cart_item_id: item.cart_item_id || null,
    name: item.name || null,
    quantity: item.quantity ?? null,
    price: item.price ?? null,
    purchase_type: item.purchase_type || null,
    measurement_unit: item.measurement_unit || null,
    increment: item.increment ?? null,
    selected_options: confirmedOptionState(item.selected_options || []),
    substitutions: sortedJson(
      (item.substitutions || []).map(confirmedItemState)
    )
  };
}

function selectedPreviewBudget(preview, budgetId) {
  if (!budgetId) {
    return undefined;
  }
  return preview.work_benefits?.eligible_budgets?.find(
    (budget) => budget.budget_id === budgetId
  );
}

function previewStateHash(preview, budgetId) {
  const budget = selectedPreviewBudget(preview, budgetId);
  const items = sortedJson(
    (preview.items || []).map(confirmedItemState)
  );
  const state = {
    store_id: preview.store?.store_id || null,
    items,
    work_budget: budget
      ? {
          team_id: preview.work_benefits?.team_id || null,
          budget_id: budget.budget_id,
          name: budget.name || null,
          remaining: budget.remaining ?? null,
          team_account_id: budget.team_account_id || null,
          expense_code_mode: budget.expense_code_mode || null,
          expense_note_required: budget.expense_note_required === true
        }
      : null
  };
  return createHash("sha256")
    .update(JSON.stringify(state), "utf8")
    .digest("base64url");
}

function previewConfirmationPayload({
  cartUuid,
  expectedTotalBeforeTip,
  expectedDeliveryAddress,
  scheduledTime,
  fulfillment,
  priority,
  applyCredits,
  pinHandoffRequired,
  budgetId,
  teamId,
  teamAccountId,
  budgetName,
  stateHash
}) {
  return {
    cart_uuid: cartUuid,
    expected_total_before_tip_cents: Math.round(
      Number(expectedTotalBeforeTip) * 100
    ),
    expected_delivery_address:
      expectedDeliveryAddress === null
        ? null
        : normalizedAddress(expectedDeliveryAddress),
    scheduled_time: normalizedTimestamp(scheduledTime),
    fulfillment,
    priority,
    apply_credits: applyCredits,
    pin_handoff_required: pinHandoffRequired,
    budget_id: budgetId || null,
    team_id: teamId || null,
    team_account_id: teamAccountId || null,
    budget_name: normalizedBudgetName(budgetName),
    state_hash: stateHash
  };
}

function projectedPreviewConfirmation(preview, stateHash) {
  const context = preview.submit_context;
  const budget = selectedPreviewBudget(preview, context.budget_id);
  return previewConfirmationPayload({
    cartUuid: context.cart_uuid,
    expectedTotalBeforeTip: context.expected_total_before_tip,
    expectedDeliveryAddress: context.expected_delivery_address,
    scheduledTime: context.scheduled_time,
    fulfillment: context.fulfillment,
    priority: context.priority,
    applyCredits: context.apply_credits,
    pinHandoffRequired: context.pin_handoff_required,
    budgetId: budget?.budget_id,
    teamId: budget ? preview.work_benefits?.team_id : undefined,
    teamAccountId: budget?.team_account_id,
    budgetName: budget?.name,
    stateHash
  });
}

function submittedPreviewConfirmation(input, stateHash) {
  const workPayment =
    input.paymentConfirmation?.type === "work_budget"
      ? input.paymentConfirmation
      : undefined;
  return previewConfirmationPayload({
    cartUuid: input.cartUuid,
    expectedTotalBeforeTip: input.expectedTotalBeforeTipCents / 100,
    expectedDeliveryAddress: input.expectedDeliveryAddress,
    scheduledTime: input.scheduledTime,
    fulfillment: input.fulfillment,
    priority: input.priority,
    applyCredits: input.applyCredits,
    pinHandoffRequired: input.pinHandoffRequired,
    budgetId: input.budgetId,
    teamId: input.teamId,
    teamAccountId: input.teamAccountId,
    budgetName: workPayment?.budgetName,
    stateHash
  });
}

function previewSignature(signingKey, payload) {
  return createHmac("sha256", signingKey)
    .update(JSON.stringify(payload), "utf8")
    .digest("base64url");
}

function createPreviewToken(signingKey, preview) {
  const stateHash = previewStateHash(
    preview,
    preview.submit_context?.budget_id
  );
  const payload = projectedPreviewConfirmation(preview, stateHash);
  return `${stateHash}.${previewSignature(signingKey, payload)}`;
}

function validPreviewToken(signingKey, input) {
  const [stateHash, suppliedSignature, ...extra] = String(
    input.previewToken || ""
  ).split(".");
  if (
    extra.length ||
    stateHash?.length !== 43 ||
    suppliedSignature?.length !== 43
  ) {
    return false;
  }
  const payload = submittedPreviewConfirmation(input, stateHash);
  const expectedSignature = previewSignature(signingKey, payload);
  const supplied = Buffer.from(suppliedSignature, "base64url");
  const expected = Buffer.from(expectedSignature, "base64url");
  return (
    supplied.length === expected.length &&
    timingSafeEqual(supplied, expected)
  );
}

function previewRecoveryArguments(input) {
  return {
    cart_uuid: input.cartUuid,
    ...(input.scheduledTime
      ? { scheduled_time: input.scheduledTime }
      : {}),
    fulfillment: input.fulfillment,
    priority: input.priority,
    include_work_benefits: true,
    ...(input.budgetId ? { budget_id: input.budgetId } : {}),
    apply_credits: input.applyCredits
  };
}

function defaultAddressCoordinates(addressList) {
  const defaultAddress = addressList?.addresses?.find(
    (address) => address.is_default === true
  );
  if (!defaultAddress) {
    throw new DoorDashCliError(
      "DoorDash did not identify a default saved address. Call list_addresses, ask the user which saved address to use, then call set_default_address with explicit confirmation.",
      { code: "DEFAULT_ADDRESS_MISSING" }
    );
  }

  if (
    !Number.isFinite(defaultAddress.latitude) ||
    !Number.isFinite(defaultAddress.longitude)
  ) {
    throw new DoorDashCliError(
      "The default DoorDash address has no usable coordinates. Update that address in DoorDash before searching again.",
      { code: "DEFAULT_ADDRESS_COORDINATES_MISSING" }
    );
  }

  return {
    lat: defaultAddress.latitude,
    lng: defaultAddress.longitude
  };
}

function normalizedChoiceText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function returnedRestaurantMenuId(data) {
  const source =
    data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const candidates = [
    source.menu_id,
    source.menuId,
    source.store?.menu_id,
    source.store?.menuId,
    source.item?.menu_id,
    source.item?.menuId
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) {
      const value = String(candidate).trim();
      if (value) {
        return value;
      }
    }
  }
  return undefined;
}

function authoritativeMenuIdForStore(storeId, menuId) {
  const normalizedStoreId = String(storeId || "").trim();
  const normalizedMenuId = String(menuId || "").trim();
  if (
    !normalizedMenuId ||
    (normalizedStoreId && normalizedMenuId === normalizedStoreId)
  ) {
    return undefined;
  }
  return normalizedMenuId;
}

function rawStoreIsRestaurant(data) {
  const source =
    data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const store = source.store || source;
  const target = normalizedChoiceText(
    store.order_target ||
      store.vertical ||
      store.business_vertical ||
      ""
  );
  const verticalId =
    store.business_vertical_id ?? store.businessVerticalId;
  const hasVerticalId =
    verticalId !== undefined &&
    verticalId !== null &&
    String(verticalId).trim() !== "";
  return (
    (hasVerticalId && Number(verticalId) === 0) ||
    target.split(" ").includes("restaurant")
  );
}

function rawItemDetails(data) {
  const source =
    data && typeof data === "object" && !Array.isArray(data)
      ? data
      : {};
  if (source.success === false || source.success === "false") {
    throw new DoorDashCliError(
      String(
        source.error_message ||
          source.fail_reason ||
          source.message ||
          source.error?.message ||
          "DoorDash item lookup failed."
      ),
      {
        code:
          source.error_reason ||
          source.code ||
          source.error?.code ||
          "DOORDASH_OPERATION_FAILED"
      }
    );
  }
  const item =
    source.item &&
    typeof source.item === "object" &&
    !Array.isArray(source.item)
      ? source.item
      : source;
  const itemId = item.item_id ?? item.menu_item_id ?? item.id;
  const name = item.name ?? item.item_name;
  if (itemId === undefined || itemId === null || !String(itemId).trim() || !name) {
    throw new DoorDashCliError(
      "DoorDash item details did not contain item_id and name.",
      {
        code: "UPSTREAM_SCHEMA_ERROR",
        itemLookupEndpointMismatch: true
      }
    );
  }
  const available =
    item.available === false ||
    item.is_available === false ||
    item.in_stock === false
      ? false
      : undefined;
  return {
    item_id: String(itemId),
    name: String(name),
    available
  };
}

function canRetryItemLookupOnRestaurantEndpoint(error) {
  const codes = [
    error?.code,
    error?.details?.code,
    error?.details?.data?.code,
    error?.details?.data?.error_reason,
    error?.details?.data?.error?.code
  ]
    .filter((value) => value !== undefined && value !== null)
    .map((value) => String(value).trim().toUpperCase());
  if (
    error?.details?.itemLookupEndpointMismatch === true ||
    codes.some(
      (code) =>
        code === "NOT_FOUND" ||
        code.endsWith("_ITEM_NOT_FOUND") ||
        code === "ITEM_NOT_FOUND"
    )
  ) {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error || "");
  return /\b(?:not (?:a )?(?:retail|grocery) item|item (?:was )?not found|no (?:such|matching) item|unknown item)\b/i.test(
    message
  );
}

function rawCartReference(value) {
  const wrapper =
    value && typeof value === "object" && !Array.isArray(value)
      ? value
      : {};
  const cart =
    wrapper.cart &&
    typeof wrapper.cart === "object" &&
    !Array.isArray(wrapper.cart)
      ? wrapper.cart
      : wrapper;
  const cartUuid =
    cart.cart_uuid ?? cart.uuid ?? cart.id ?? wrapper.cart_uuid;
  const storeId =
    cart.store_id ??
    cart.store?.store_id ??
    cart.store?.id ??
    wrapper.store_id;
  const items = Array.isArray(cart.items)
    ? cart.items
    : Array.isArray(wrapper.items)
      ? wrapper.items
      : undefined;
  return {
    cart_uuid:
      cartUuid === undefined || cartUuid === null
        ? undefined
        : String(cartUuid),
    store_id:
      storeId === undefined || storeId === null
        ? undefined
        : String(storeId),
    items
  };
}

function comparableItemId(value) {
  return String(value || "").replace(/^i_/, "");
}

function selectedOptionsComparisonKey(options) {
  const normalized = (Array.isArray(options) ? options : [])
    .map((option) => {
      const nested = JSON.parse(
        selectedOptionsComparisonKey(option.options)
      );
      return {
        option_id: option.option_id || null,
        option_name: option.option_name || null,
        group_name: option.group_name || null,
        quantity: Number(option.quantity ?? 1),
        ...(nested.length ? { options: nested } : {})
      };
    })
    .sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right))
    );
  return JSON.stringify(normalized);
}

function comparableOptionId(value) {
  return String(value || "").replace(/^o_/, "");
}

function selectedOptionMatches(source, current) {
  const sourceId = comparableOptionId(source.option_id);
  const currentId = comparableOptionId(current.option_id);
  const sourceName = normalizedChoiceText(source.option_name);
  const currentName = normalizedChoiceText(current.option_name);
  const sourceGroup = normalizedChoiceText(source.group_name);
  const currentGroup = normalizedChoiceText(current.group_name);
  const sameIdentity =
    sourceId && currentId
      ? sourceId === currentId
      : Boolean(sourceName && sourceName === currentName);
  if (!sameIdentity) {
    return false;
  }
  if (sourceGroup && sourceGroup !== currentGroup) {
    return false;
  }
  if (
    Number(source.quantity ?? 1) !== Number(current.quantity ?? 1)
  ) {
    return false;
  }
  return selectedOptionsContain(
    source.options,
    current.options
  );
}

function selectedOptionsContain(sourceOptions, currentOptions) {
  const source = Array.isArray(sourceOptions) ? sourceOptions : [];
  const current = Array.isArray(currentOptions) ? currentOptions : [];
  if (source.length > current.length) {
    return false;
  }

  // IDs and names can repeat across modifier groups. Consume each current
  // option once instead of letting one selection satisfy several source paths.
  const currentMatches = new Array(current.length).fill(-1);
  const assign = (sourceIndex, visited) => {
    for (
      let currentIndex = 0;
      currentIndex < current.length;
      currentIndex += 1
    ) {
      if (
        visited.has(currentIndex) ||
        !selectedOptionMatches(source[sourceIndex], current[currentIndex])
      ) {
        continue;
      }
      visited.add(currentIndex);
      if (
        currentMatches[currentIndex] === -1 ||
        assign(currentMatches[currentIndex], visited)
      ) {
        currentMatches[currentIndex] = sourceIndex;
        return true;
      }
    }
    return false;
  };

  return source.every((_, sourceIndex) =>
    assign(sourceIndex, new Set())
  );
}

function itemComparisonSummary(items) {
  const summary = new Map();
  for (const item of items) {
    const itemId = comparableItemId(item.item_id);
    if (!itemId) {
      continue;
    }
    const current = summary.get(itemId) || {
      name: item.name || item.item_id,
      quantity: 0,
      variants: new Map()
    };
    const quantity = Number(item.quantity ?? 1);
    const variant = selectedOptionsComparisonKey(item.selected_options);
    current.quantity += quantity;
    current.variants.set(
      variant,
      (current.variants.get(variant) || 0) + quantity
    );
    summary.set(itemId, current);
  }
  return summary;
}

function variantSummariesMatch(sourceVariants, currentVariants) {
  const sourceTotal = [...sourceVariants.values()].reduce(
    (total, quantity) => total + quantity,
    0
  );
  const currentTotal = [...currentVariants.values()].reduce(
    (total, quantity) => total + quantity,
    0
  );
  const source = [...sourceVariants].map(([variant, quantity]) => ({
    options: JSON.parse(variant),
    quantity
  }));
  const current = [...currentVariants].map(([variant, quantity]) => ({
    options: JSON.parse(variant),
    quantity
  }));
  const compatible = (sourceVariant, currentVariant) =>
    selectedOptionsContain(
      sourceVariant.options,
      currentVariant.options
    );

  if (
    source.length === 0 ||
    current.length === 0 ||
    source.some(
      (variant) =>
        !Number.isFinite(variant.quantity) || variant.quantity <= 0
    ) ||
    current.some(
      (variant) =>
        !Number.isFinite(variant.quantity) || variant.quantity <= 0
    ) ||
    !Number.isFinite(sourceTotal) ||
    !Number.isFinite(currentTotal) ||
    sourceTotal <= 0 ||
    currentTotal <= 0
  ) {
    return false;
  }

  const sourceNode = 0;
  const firstSourceVariantNode = 1;
  const firstCurrentVariantNode = firstSourceVariantNode + source.length;
  const sinkNode = firstCurrentVariantNode + current.length;
  const nodeCount = sinkNode + 1;
  const capacity = Array.from(
    { length: nodeCount },
    () => new Array(nodeCount).fill(0)
  );
  const totalCapacity = sourceTotal * currentTotal;
  if (!Number.isFinite(totalCapacity) || totalCapacity <= 0) {
    return false;
  }

  // Cross-multiplication preserves variant proportions when the item total
  // changes. Residual flow lets broad partial variants yield capacity to more
  // specific variants instead of double-counting every compatible cart line.
  for (let sourceIndex = 0; sourceIndex < source.length; sourceIndex += 1) {
    const variantNode = firstSourceVariantNode + sourceIndex;
    capacity[sourceNode][variantNode] =
      source[sourceIndex].quantity * currentTotal;
    for (
      let currentIndex = 0;
      currentIndex < current.length;
      currentIndex += 1
    ) {
      if (compatible(source[sourceIndex], current[currentIndex])) {
        capacity[variantNode][firstCurrentVariantNode + currentIndex] =
          totalCapacity;
      }
    }
  }
  for (
    let currentIndex = 0;
    currentIndex < current.length;
    currentIndex += 1
  ) {
    capacity[firstCurrentVariantNode + currentIndex][sinkNode] =
      current[currentIndex].quantity * sourceTotal;
  }

  const tolerance = Math.max(1, totalCapacity) * 1e-9;
  let matchedCapacity = 0;
  while (matchedCapacity + tolerance < totalCapacity) {
    const parent = new Array(nodeCount).fill(-1);
    parent[sourceNode] = sourceNode;
    const queue = [sourceNode];
    for (
      let cursor = 0;
      cursor < queue.length && parent[sinkNode] === -1;
      cursor += 1
    ) {
      const node = queue[cursor];
      for (let next = 0; next < nodeCount; next += 1) {
        if (parent[next] === -1 && capacity[node][next] > tolerance) {
          parent[next] = node;
          queue.push(next);
          if (next === sinkNode) {
            break;
          }
        }
      }
    }
    if (parent[sinkNode] === -1) {
      break;
    }

    let pathCapacity = Number.POSITIVE_INFINITY;
    for (let node = sinkNode; node !== sourceNode; node = parent[node]) {
      pathCapacity = Math.min(
        pathCapacity,
        capacity[parent[node]][node]
      );
    }
    for (let node = sinkNode; node !== sourceNode; node = parent[node]) {
      const previous = parent[node];
      capacity[previous][node] -= pathCapacity;
      capacity[node][previous] += pathCapacity;
    }
    matchedCapacity += pathCapacity;
  }

  // Receipt order_items expose only a partial selection tree. Require every
  // selection the receipt did expose, but do not call richer cart detail a
  // change merely because the receipt omitted descendants or siblings.
  return Math.abs(totalCapacity - matchedCapacity) <= tolerance;
}

function reorderComparisonWarnings(sourceItems = [], cartItems = []) {
  const cartById = itemComparisonSummary(cartItems);
  const sourceById = itemComparisonSummary(sourceItems);
  const warnings = [];

  for (const [itemId, source] of sourceById) {
    const current = cartById.get(itemId);
    if (!current) {
      warnings.push(
        `${source.name || itemId} was present in the source order but is missing from the reordered cart.`
      );
      continue;
    }
    const sourceQuantity = source.quantity;
    const currentQuantity = current.quantity;
    if (sourceQuantity !== currentQuantity) {
      warnings.push(
        `${source.name || itemId} changed from quantity ${sourceQuantity} in history to ${currentQuantity} in the reordered cart.`
      );
    }
    if (!variantSummariesMatch(source.variants, current.variants)) {
      warnings.push(
        `${source.name || itemId} has different modifier selections in the reordered cart than in the source order.`
      );
    }
  }

  for (const [itemId, current] of cartById) {
    if (!sourceById.has(itemId)) {
      warnings.push(
        `${current.name || itemId} appears in the reordered cart but not in the source order.`
      );
    }
  }
  return warnings;
}

function statusValue(statusResult) {
  return normalizeOrderStatusData(statusResult)?.status || null;
}

function orderUuidFromSubmit(submitResult) {
  const value =
    submitResult?.order_uuid ||
    submitResult?.orderUuid ||
    submitResult?.order?.order_uuid ||
    null;
  if (
    typeof value !== "string" &&
    (typeof value !== "number" || !Number.isFinite(value))
  ) {
    return null;
  }
  return String(value).trim() || null;
}

function requireJson(req, res, next) {
  if (!req.is("application/json")) {
    res.status(415).json({ error: "Content-Type must be application/json." });
    return;
  }
  next();
}

function applySecurityHeaders(_req, res, next) {
  res.set({
    "Content-Security-Policy":
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff"
  });
  next();
}

async function assertCurrentPurchaseAccess(securityStore, authInfo) {
  const current = await securityStore.verifyToken(authInfo?.token);
  if (!current?.allowPurchases) {
    throw new DoorDashCliError(
      "This bearer token does not allow checkout or card details. Enable its checkbox in the local UI."
    );
  }
  return current;
}

function validateWorkPayment(input, preview, previewArguments) {
  const changedDetails = {
    code: "WORK_BUDGET_CHANGED",
    cartUuid: input.cartUuid,
    previewArguments
  };
  const hasTeamId = Boolean(input.teamId);
  const hasBudgetId = Boolean(input.budgetId);
  if (hasTeamId !== hasBudgetId) {
    throw new DoorDashCliError(
      "team_id and budget_id must be copied together from the same preview.",
      changedDetails
    );
  }

  if (!hasTeamId) {
    if (input.paymentConfirmation.type === "work_budget") {
      throw new DoorDashCliError(
        "Work-budget confirmation requires team_id and budget_id from the same preview.",
        changedDetails
      );
    }
    return;
  }

  if (input.paymentConfirmation.type !== "work_budget") {
    throw new DoorDashCliError(
      "A work-budget submission requires a work_budget payment confirmation.",
      changedDetails
    );
  }

  const quoteTeamId =
    preview?.quote?.company_payment_info?.team_order_info?.team_id;
  if (quoteTeamId && String(quoteTeamId) !== String(input.teamId)) {
    throw new DoorDashCliError(
      "The work-benefits team changed since confirmation.",
      changedDetails
    );
  }

  const budgets =
    preview?.quote?.expense_order_options
      ?.all_eligible_expense_order_budgets || [];
  const budget = budgets.find(
    (entry) => String(entry.id) === String(input.budgetId)
  );
  if (!budget) {
    throw new DoorDashCliError(
      "The selected work budget is no longer eligible. Review a new preview.",
      changedDetails
    );
  }
  if (
    budget.name !== undefined &&
    String(budget.name).trim().toLowerCase() !==
      input.paymentConfirmation.budgetName.trim().toLowerCase()
  ) {
    throw new DoorDashCliError(
      "The selected work budget name no longer matches.",
      changedDetails
    );
  }
  const teamAccountId = budget.team_account_id;
  if (
    teamAccountId &&
    String(teamAccountId) !== String(input.teamAccountId || "")
  ) {
    throw new DoorDashCliError(
      "Copy team_account_id from the selected work budget.",
      changedDetails
    );
  }
  const expenseCodeRequired =
    String(budget.expense_code_mode || "").trim().toLowerCase() ===
    "required";
  if (expenseCodeRequired && !input.expenseCode) {
    throw new DoorDashCliError(
      "The selected work budget requires expense_code. Ask the user for it, then call order_submit once with the same confirmed fields plus expense_code.",
      {
        code: "WORK_EXPENSE_DETAILS_REQUIRED",
        cartUuid: input.cartUuid
      }
    );
  }
  const expenseNoteRequired =
    budget.is_expense_note_required === true ||
    String(budget.is_expense_note_required || "").trim().toLowerCase() ===
      "true";
  if (expenseNoteRequired && !input.expenseNotes) {
    throw new DoorDashCliError(
      "The selected work budget requires expense_notes. Ask the user for them, then call order_submit once with the same confirmed fields plus expense_notes.",
      {
        code: "WORK_EXPENSE_DETAILS_REQUIRED",
        cartUuid: input.cartUuid
      }
    );
  }
}

function validateCardPayment(input, paymentMethods) {
  if (input.paymentConfirmation.type === "account_default") {
    return;
  }

  if (input.paymentConfirmation.type !== "card") {
    throw new DoorDashCliError(
      "Personal checkout requires a card or account-default confirmation."
    );
  }

  const defaultId = paymentMethods?.default_payment_method_id;
  const defaultCard = (paymentMethods?.cards || []).find(
    (card) =>
      (defaultId !== undefined &&
        defaultId !== null &&
        card.payment_method_id !== undefined &&
        card.payment_method_id !== null &&
        String(card.payment_method_id) === String(defaultId)) ||
      ((defaultId === undefined || defaultId === null) &&
        card.is_default === true)
  );
  if (!defaultCard) {
    throw new DoorDashCliError(
      "DoorDash did not expose a default card. Use account_default confirmation only after the user explicitly accepts the unseen account default, or use browser checkout."
    );
  }

  if (
    String(defaultCard.last4) !== input.paymentConfirmation.last4 ||
    String(defaultCard.brand || "").trim().toLowerCase() !==
      input.paymentConfirmation.brand.trim().toLowerCase()
  ) {
    throw new DoorDashCliError(
      "The default card changed since confirmation. Call list_payment_methods and ask the user to confirm the current default card.",
      { code: "PAYMENT_METHOD_CHANGED" }
    );
  }
}

export function createDoorDashApp({
  securityStore,
  adminAccessToken,
  browserUrl = "http://127.0.0.1:8787",
  toolPrefix,
  cliTimeoutMs = 120_000,
  runCli = runDoorDashCli,
  runTokenExport,
  credentialManager,
  activityLog = new ActivityLog({ capacity: 100 }),
  startedAt = new Date(),
  pollDelay = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds))
}) {
  if (!securityStore) {
    throw new Error("createDoorDashApp requires securityStore.");
  }
  const { instructions, formatInstructions } = createToolNameGuidance(toolPrefix);
  const credentials = credentialManager || new DoorDashCredentialManager({
    securityStore,
    runCli,
    timeoutMs: cliTimeoutMs
  });
  const previewSigningKey = createHash("sha256")
    .update(`doordash-mcp-preview-v1:${adminAccessToken}`, "utf8")
    .digest();
  const inFlightCartWrites = new Set();
  const knownMenuIdsByStore = new Map();
  let activeCheckoutStateChange = null;

  function rememberMenuId(storeId, menuId) {
    const normalizedStoreId = String(storeId || "").trim();
    const normalizedMenuId = authoritativeMenuIdForStore(
      normalizedStoreId,
      menuId
    );
    if (normalizedStoreId && normalizedMenuId) {
      knownMenuIdsByStore.set(normalizedStoreId, normalizedMenuId);
    }
  }

  function sanitizeProjectedItemDetailsMenu(projected, storeId) {
    const menuId =
      authoritativeMenuIdForStore(storeId, projected?.menu_id) ||
      authoritativeMenuIdForStore(storeId, projected?.store?.menu_id) ||
      authoritativeMenuIdForStore(storeId, projected?.item?.menu_id);
    const syntheticMenuIdReturned = [
      projected?.menu_id,
      projected?.store?.menu_id,
      projected?.item?.menu_id
    ].some(
      (candidate) =>
        candidate !== undefined &&
        String(candidate).trim() === String(storeId).trim()
    );
    const warnings = [...(projected?.warnings || [])];
    if (syntheticMenuIdReturned) {
      warnings.push(
        "DoorDash returned store_id as menu_id. That synthetic value was omitted and cannot be sent to add_cart_items."
      );
    }
    return contracts.itemDetails.successSchema.parse({
      ...projected,
      menu_id: menuId,
      ...(projected?.store
        ? { store: { ...projected.store, menu_id: menuId } }
        : {}),
      item: { ...projected.item, menu_id: menuId },
      ...(warnings.length ? { warnings: [...new Set(warnings)] } : {})
    });
  }

  function sanitizeProjectedMenu(projected, storeId) {
    const menuId = authoritativeMenuIdForStore(storeId, projected?.menu_id);
    if (!menuId) {
      throw new DoorDashCliError(
        "DoorDash returned store_id as menu_id. That synthetic value cannot be handed to item or cart tools.",
        {
          code: "RESTAURANT_MENU_ID_UNAVAILABLE",
          storeId
        }
      );
    }
    return contracts.menu.successSchema.parse({
      ...projected,
      menu_id: menuId,
      ...(projected?.store
        ? { store: { ...projected.store, menu_id: menuId } }
        : {}),
      items: projected.items.map((item) => ({
        ...item,
        menu_id:
          authoritativeMenuIdForStore(storeId, item.menu_id) || menuId
      }))
    });
  }

  function rememberProjectedMenuIds(projected) {
    const candidates = [
      projected,
      ...(projected?.carts || []),
      ...(projected?.orders || [])
    ];
    for (const candidate of candidates) {
      rememberMenuId(
        candidate?.store?.store_id,
        candidate?.menu_id || candidate?.store?.menu_id
      );
    }
  }

  function acquireCheckoutStateChange({
    operation,
    cartUuid,
    stateScope
  }) {
    if (activeCheckoutStateChange) {
      throw new DoorDashCliError(
        `Cannot start ${operation} while ${activeCheckoutStateChange.operation} is still changing checkout state. Wait for that call's result, then inspect state once; do not run either change again blindly.`,
        {
          code: "CHECKOUT_STATE_CHANGE_IN_PROGRESS",
          cartUuid,
          stateScope
        }
      );
    }
    const token = Symbol(operation);
    activeCheckoutStateChange = { token, operation };
    return token;
  }

  function releaseCheckoutStateChange(token) {
    if (activeCheckoutStateChange?.token === token) {
      activeCheckoutStateChange = null;
    }
  }

  function projectSignedPreview(data, input) {
    const projected = projectWithContract(contracts.orderPreview, {
      ...data,
      mcp_preview_token: "pending",
      mcp_preview_options: {
        scheduled_time: input.scheduledTime,
        fulfillment: input.fulfillment,
        priority: input.priority,
        apply_credits: input.applyCredits,
        budget_id: input.budgetId
      }
    });
    const previewToken = createPreviewToken(previewSigningKey, projected);
    return contracts.orderPreview.successSchema.parse({
      ...projected,
      submit_context: {
        ...projected.submit_context,
        preview_token: previewToken
      }
    });
  }

  async function executeCli(
    args,
    {
      allowPurchases = false,
      project = (data) => data
    } = {}
  ) {
    const command = buildCliArguments(args);
    const pending = activityLog.start(command);
    let data;

    try {
      const execution = await credentials.run(args, {
        allowPurchases,
        timeoutMs: cliTimeoutMs
      });
      data = extractCliStructuredContent(execution);
      const output = project(data);
      activityLog.succeed(pending, data);
      return output;
    } catch (error) {
      activityLog.fail(
        pending,
        data === undefined
          ? safeErrorResult(error)
          : {
              data,
              projection_error: safeErrorResult(error)
            }
      );
      throw error;
    }
  }

  async function inspectActiveCarts(storeId) {
    const rawCartList = await executeCli(
      listCartsArgs({ storeId }),
      { project: (data) => data }
    );
    projectWithContract(contracts.cartList, rawCartList);
    if (
      rawCartList.truncated === true ||
      (typeof rawCartList.truncated === "string" &&
        rawCartList.truncated.trim().toLowerCase() === "true")
    ) {
      throw new DoorDashCliError(
        "DoorDash returned a truncated active-cart list, so existing same-store cart contents cannot be ruled out. No cart mutation was attempted.",
        {
          code: "ACTIVE_CART_STATE_UNKNOWN",
          storeId
        }
      );
    }

    const carts = [];
    for (const rawCart of rawCartList.carts) {
      const reference = rawCartReference(rawCart);
      if (reference.store_id && reference.store_id !== storeId) {
        continue;
      }
      if (!reference.cart_uuid) {
        throw new DoorDashCliError(
          "DoorDash listed an active cart without the cart_uuid needed to inspect it. No cart mutation was attempted.",
          {
            code: "ACTIVE_CART_STATE_UNKNOWN",
            storeId
          }
        );
      }

      try {
        const cart = reference.items
          ? projectWithContract(contracts.cart, rawCart)
          : await executeCli(
              showCartArgs({ cartUuid: reference.cart_uuid }),
              {
                project: (data) =>
                  projectWithContract(contracts.cart, data)
              }
            );
        if (cart.cart_uuid !== reference.cart_uuid) {
          throw new DoorDashCliError(
            `DoorDash returned cart ${cart.cart_uuid} while inspecting active cart ${reference.cart_uuid}.`,
            { code: "UPSTREAM_SCHEMA_ERROR" }
          );
        }
        if (cart.store?.store_id && cart.store.store_id !== storeId) {
          throw new DoorDashCliError(
            `DoorDash returned store ${cart.store.store_id} while inspecting carts for store ${storeId}.`,
            { code: "UPSTREAM_SCHEMA_ERROR" }
          );
        }
        carts.push(cart);
      } catch (error) {
        throw new DoorDashCliError(
          `DoorDash listed active cart ${reference.cart_uuid}, but its contents could not be verified. No cart mutation was attempted.`,
          {
            code: "ACTIVE_CART_STATE_UNKNOWN",
            cartUuid: reference.cart_uuid,
            storeId,
            requiresCredentialRenewal: error?.details?.requiresCredentialRenewal === true,
            cause: error instanceof Error ? error.message : String(error)
          }
        );
      }
    }
    return carts;
  }

  async function invoke(args, options = {}, authInfo) {
    const contract = options.contract || contractForCommand(args);
    const transform = options.transform || ((data) => data);
    let stateChangeToken;
    try {
      if (options.requiresPurchaseAccess) {
        await assertCurrentPurchaseAccess(securityStore, authInfo);
      }
      if (options.stateMutation) {
        stateChangeToken = acquireCheckoutStateChange(
          options.stateMutation
        );
      }
      const projected = await executeCli(args, {
        ...options,
        project: (data) => projectWithContract(contract, transform(data))
      });
      rememberProjectedMenuIds(projected);
      return toToolResult(projected);
    } catch (error) {
      const isLockConflict =
        error?.details?.code === "CHECKOUT_STATE_CHANGE_IN_PROGRESS";
      const isConfirmedFailure =
        error?.name === "DoorDashOperationError";
      if (
        options.mutationOutcome &&
        !isLockConflict &&
        !isConfirmedFailure &&
        !stoppedBeforeCredentialExecution(error)
      ) {
        const outcome = options.mutationOutcome;
        return toolError(
          new DoorDashCliError(outcome.message, {
            code: outcome.code,
            cartUuid: outcome.cartUuid,
            addressId: outcome.addressId,
            stateScope: outcome.stateScope,
            requiresCredentialRenewal: error?.details?.requiresCredentialRenewal === true,
            cause: error instanceof Error ? error.message : String(error)
          }),
          contract
        );
      }
      return toolError(error, contract);
    } finally {
      releaseCheckoutStateChange(stateChangeToken);
    }
  }

  async function invokeAtDefaultAddress(
    input,
    buildArgs,
    authInfo
  ) {
    try {
      const addresses = await executeCli(listAddressesArgs(), {
        project: (data) => projectWithContract(contracts.addresses, data)
      });
      const coordinates = defaultAddressCoordinates(addresses);
      return invoke(
        buildArgs({
          ...input,
          ...coordinates
        }),
        {},
        authInfo
      );
    } catch (error) {
      return toolError(error, contracts.storeSearch);
    }
  }

  async function resolveRestaurantMenuContext(input) {
    const knownMenuId = knownMenuIdsByStore.get(input.storeId);
    if (knownMenuId) {
      return {
        lookupMenuId: knownMenuId,
        authoritativeMenuId: knownMenuId
      };
    }
    const suppliedMenuId = authoritativeMenuIdForStore(
      input.storeId,
      input.menuId
    );
    if (suppliedMenuId) {
      return {
        lookupMenuId: suppliedMenuId,
        authoritativeMenuId: suppliedMenuId
      };
    }

    const projectedMenu = await executeCli(
      menuArgs({ storeId: input.storeId }),
      { project: (data) => projectWithContract(contracts.menu, data) }
    );
    const menu = sanitizeProjectedMenu(projectedMenu, input.storeId);
    rememberProjectedMenuIds(menu);
    return {
      lookupMenuId: menu.menu_id,
      authoritativeMenuId: menu.menu_id
    };
  }

  async function findItems(input) {
    try {
      let storeDetails;
      try {
        storeDetails = await executeCli(
          storeDetailsArgs({ storeId: input.storeId }),
          { project: (data) => data }
        );
      } catch {
        // Let the catalog endpoint handle stores whose vertical is unknown.
      }
      if (rawStoreIsRestaurant(storeDetails)) {
        return toolError(
          new DoorDashCliError(
            `find_items searches grocery and retail catalogs only. This store is a restaurant; call get_menu with store_id ${input.storeId}. Do not retry find_items for this store.`,
            {
              code: "RESTAURANT_REQUIRES_MENU",
              storeId: input.storeId
            }
          ),
          contracts.itemSearch
        );
      }
      const projected = await executeCli(findItemsArgs(input), {
        project: (data) => projectWithContract(contracts.itemSearch, data)
      });
      return toToolResult(projected);
    } catch (error) {
      return toolError(error, contracts.itemSearch);
    }
  }

  async function getItemDetails(input) {
    const restaurantItem =
      input.itemId.startsWith("i_") || Boolean(input.menuId);
    if (!restaurantItem) {
      try {
        const rawProjected = await executeCli(itemDetailsArgs(input), {
          project: (data) =>
            projectWithContract(contracts.itemDetails, {
              ...data,
              mcp_option_queries: input.optionQueries,
              store:
                data?.store ||
                (data?.store_id
                  ? undefined
                  : { store_id: input.storeId })
            })
        });
        const projected = sanitizeProjectedItemDetailsMenu(
          rawProjected,
          input.storeId
        );
        rememberProjectedMenuIds(projected);
        return toToolResult(projected);
      } catch (error) {
        return toolError(error, contracts.itemDetails);
      }
    }

    try {
      const menuContext = await resolveRestaurantMenuContext(input);
      let authoritativeMenuId = menuContext.authoritativeMenuId;
      const projected = await executeCli(
        restaurantItemDetailsArgs({
          storeId: input.storeId,
          menuId: menuContext.lookupMenuId,
          itemId: input.itemId
        }),
        {
          project: (data) => {
            authoritativeMenuId =
              authoritativeMenuIdForStore(
                input.storeId,
                returnedRestaurantMenuId(data)
              ) || authoritativeMenuId;
            return projectWithContract(contracts.itemDetails, {
              ...data,
              menu_id: authoritativeMenuId,
              mcp_option_queries: input.optionQueries,
              store:
                data?.store ||
                (data?.store_id
                  ? undefined
                  : { store_id: input.storeId })
            });
          }
        }
      );
      const sanitizedProjected = sanitizeProjectedItemDetailsMenu(
        projected,
        input.storeId
      );
      if (authoritativeMenuId) {
        rememberMenuId(input.storeId, authoritativeMenuId);
      }
      return toToolResult(sanitizedProjected);
    } catch (error) {
      return toolError(error, contracts.itemDetails);
    }
  }

  async function reorder(input) {
    let stateChangeToken;
    try {
      stateChangeToken = acquireCheckoutStateChange({
        operation: "reorder",
        stateScope: "carts"
      });
      const sourceOrder = await executeCli(
        receiptArgs({ orderUuid: input.orderUuid }),
        {
          project: (data) =>
            projectWithContract(contracts.receipt, {
              ...data,
              mcp_order_uuid: input.orderUuid
            })
        }
      );
      if (sourceOrder.order_uuid !== input.orderUuid) {
        throw new DoorDashCliError(
          `DoorDash returned receipt ${sourceOrder.order_uuid || "without an order_uuid"} while inspecting order ${input.orderUuid}. No reorder was attempted.`,
          { code: "UPSTREAM_SCHEMA_ERROR" }
        );
      }
      const storeId = sourceOrder.store?.store_id;
      if (!storeId) {
        throw new DoorDashCliError(
          "DoorDash did not return the source order's store_id. No reorder was attempted.",
          { code: "UPSTREAM_SCHEMA_ERROR" }
        );
      }

      const activeCarts = await inspectActiveCarts(storeId);
      const nonemptyCart = activeCarts.find(
        (cart) => cart.items.length > 0
      );
      if (nonemptyCart) {
        throw new DoorDashCliError(
          `A nonempty DoorDash cart already exists at this store (${nonemptyCart.cart_uuid}). No reorder was attempted. Inspect that cart before choosing whether to extend or replace it.`,
          {
            code: "ACTIVE_CART_EXISTS",
            cartUuid: nonemptyCart.cart_uuid,
            storeId
          }
        );
      }

      let reordered;
      try {
        reordered = await executeCli(
          reorderArgs({ orderUuid: input.orderUuid }),
          {
            project: (data) => projectWithContract(contracts.reorder, data)
          }
        );
      } catch (error) {
        if (error?.name === "DoorDashOperationError" || stoppedBeforeCredentialExecution(error)) {
          throw error;
        }
        throw new DoorDashCliError(
          "DoorDash did not confirm the new reorder cart_uuid. Never reorder this order again blindly. Call list_carts once and inspect the newest cart.",
          {
            code: "REORDER_OUTCOME_UNKNOWN",
            storeId,
            stateScope: "carts",
            requiresCredentialRenewal: error?.details?.requiresCredentialRenewal === true,
            cause: error instanceof Error ? error.message : String(error)
          }
        );
      }

      try {
        const hydrated = await executeCli(
          showCartArgs({ cartUuid: reordered.cart_uuid }),
          {
            project: (data) => projectWithContract(contracts.cart, data)
          }
        );
        if (hydrated.cart_uuid !== reordered.cart_uuid) {
          throw new DoorDashCliError(
            `DoorDash returned cart ${hydrated.cart_uuid} while hydrating reordered cart ${reordered.cart_uuid}.`,
            { code: "UPSTREAM_SCHEMA_ERROR" }
          );
        }
        if (
          hydrated.store?.store_id &&
          hydrated.store.store_id !== storeId
        ) {
          throw new DoorDashCliError(
            `DoorDash returned store ${hydrated.store.store_id} while hydrating a reorder for store ${storeId}.`,
            { code: "UPSTREAM_SCHEMA_ERROR" }
          );
        }
        const warnings = [
          ...(reordered.warnings || []),
          ...(hydrated.warnings || []),
          ...reorderComparisonWarnings(sourceOrder.items, hydrated.items)
        ];
        const result = contracts.reorder.successSchema.parse({
          ...hydrated,
          schema: reordered.schema,
          version: reordered.version,
          kind: "reorder",
          cart_uuid: reordered.cart_uuid,
          ...(warnings.length ? { warnings: [...new Set(warnings)] } : {})
        });
        rememberProjectedMenuIds(result);
        return toToolResult(result);
      } catch (error) {
        throw new DoorDashCliError(
          `DoorDash created cart ${reordered.cart_uuid}, but its contents could not be verified. Call show_cart once with this cart_uuid; do not reorder again.`,
          {
            code: "REORDER_HYDRATION_FAILED",
            cartUuid: reordered.cart_uuid,
            storeId,
            requiresCredentialRenewal: error?.details?.requiresCredentialRenewal === true,
            cause: error instanceof Error ? error.message : String(error)
          }
        );
      }
    } catch (error) {
      return toolError(error, contracts.reorder);
    } finally {
      releaseCheckoutStateChange(stateChangeToken);
    }
  }

  async function getMenu(input) {
    try {
      const rawProjected = await executeCli(menuArgs(input), {
        project: (data) => projectWithContract(contracts.menu, data)
      });
      const projected = sanitizeProjectedMenu(rawProjected, input.storeId);
      rememberProjectedMenuIds(projected);
      return toToolResult(projected);
    } catch (error) {
      return toolError(error, contracts.menu);
    }
  }

  async function removeCartItem(input) {
    let stateChangeToken;
    try {
      stateChangeToken = acquireCheckoutStateChange({
        operation: "remove_cart_item",
        cartUuid: input.cartUuid,
        stateScope: "cart"
      });
      const before = await executeCli(
        showCartArgs({ cartUuid: input.cartUuid }),
        {
          project: (data) => projectWithContract(contracts.cart, data)
        }
      );
      if (before.cart_uuid !== input.cartUuid) {
        throw new DoorDashCliError(
          `DoorDash returned cart ${before.cart_uuid} while inspecting ${input.cartUuid}. No item was removed.`,
          { code: "UPSTREAM_SCHEMA_ERROR" }
        );
      }
      if (before.items_truncation?.omitted) {
        throw new DoorDashCliError(
          "The cart is truncated, so the requested old and replacement lines cannot be verified safely. No item was removed.",
          {
            code: "ACTIVE_CART_STATE_UNKNOWN",
            cartUuid: input.cartUuid
          }
        );
      }
      const oldLine = before.items.find(
        (item) => item.cart_item_id === input.cartItemId
      );
      if (!oldLine) {
        throw new DoorDashCliError(
          `Cart line ${input.cartItemId} is not present. No item was removed.`,
          {
            code: "CART_LINE_NOT_FOUND",
            cartUuid: input.cartUuid
          }
        );
      }
      if (input.replacementCartItemId) {
        if (input.replacementCartItemId === input.cartItemId) {
          throw new DoorDashCliError(
            "replacement_cart_item_id must identify a different, already-added cart line. No item was removed.",
            {
              code: "REPLACEMENT_LINE_NOT_FOUND",
              cartUuid: input.cartUuid
            }
          );
        }
        const replacementLine = before.items.find(
          (item) =>
            item.cart_item_id === input.replacementCartItemId
        );
        if (!replacementLine) {
          throw new DoorDashCliError(
            `Replacement cart line ${input.replacementCartItemId} is not present. Add and verify the replacement before removing the old line.`,
            {
              code: "REPLACEMENT_LINE_NOT_FOUND",
              cartUuid: input.cartUuid
            }
          );
        }
      }

      try {
        await executeCli(removeCartItemArgs(input), {
          project: (data) =>
            projectWithContract(contracts.cartMutation, {
              ...data,
              cart_uuid: data?.cart_uuid || input.cartUuid
            })
        });
      } catch (error) {
        if (error?.name === "DoorDashOperationError" || stoppedBeforeCredentialExecution(error)) {
          throw error;
        }
        throw new DoorDashCliError(
          "DoorDash did not confirm whether the cart line was removed. Do not call remove_cart_item again. Call show_cart once and compare cart_item_id values.",
          {
            code: "CART_MUTATION_OUTCOME_UNKNOWN",
            cartUuid: input.cartUuid,
            stateScope: "cart",
            requiresCredentialRenewal: error?.details?.requiresCredentialRenewal === true,
            cause: error instanceof Error ? error.message : String(error)
          }
        );
      }

      let after;
      try {
        after = await executeCli(
          showCartArgs({ cartUuid: input.cartUuid }),
          {
            project: (data) => projectWithContract(contracts.cart, data)
          }
        );
      } catch (error) {
        throw new DoorDashCliError(
          "DoorDash reported the removal but the remaining cart could not be verified. Do not remove the line again; call show_cart once.",
          {
            code: "CART_REMOVAL_HYDRATION_FAILED",
            cartUuid: input.cartUuid,
            requiresCredentialRenewal: error?.details?.requiresCredentialRenewal === true,
            cause: error instanceof Error ? error.message : String(error)
          }
        );
      }
      if (after.items_truncation?.omitted) {
        throw new DoorDashCliError(
          "DoorDash reported the removal, but the hydrated cart was truncated, so the old-line removal and replacement preservation cannot be verified. Do not retry the removal; call show_cart once.",
          {
            code: "CART_REMOVAL_HYDRATION_FAILED",
            cartUuid: input.cartUuid
          }
        );
      }
      if (
        after.cart_uuid !== input.cartUuid ||
        after.items.some(
          (item) => item.cart_item_id === input.cartItemId
        ) ||
        (input.replacementCartItemId &&
          !after.items.some(
            (item) =>
              item.cart_item_id === input.replacementCartItemId
          ))
      ) {
        throw new DoorDashCliError(
          "DoorDash reported the removal, but the hydrated cart did not confirm the intended old-line removal and replacement preservation. Do not retry the removal; inspect this cart once.",
          {
            code: "CART_REMOVAL_HYDRATION_FAILED",
            cartUuid: input.cartUuid
          }
        );
      }
      rememberProjectedMenuIds(after);
      return toToolResult(after);
    } catch (error) {
      return toolError(error, contracts.cart);
    } finally {
      releaseCheckoutStateChange(stateChangeToken);
    }
  }

  async function previewOrder(input, authInfo) {
    let preferPriority = false;
    if (input.priority === undefined && !input.scheduledTime && input.fulfillment !== "pickup") {
      try {
        preferPriority = (await securityStore.getOrderPreferences()).preferPriority;
      } catch {
        return toolError(new DoorDashCliError(
          "Order preferences are unavailable. No preview was attempted; try again when the database is available.",
          { code: "ORDER_PREFERENCES_UNAVAILABLE" }
        ), contracts.orderPreview);
      }
    }
    let stateChangeToken;
    try {
      stateChangeToken = acquireCheckoutStateChange({
        operation: "preview_order",
        cartUuid: input.cartUuid,
        stateScope: "cart"
      });
      const previewInput = { ...input, priority: input.priority === true };
      let rawPreview;
      let projected = await executeCli(previewOrderArgs(previewInput), {
        project: (data) => {
          rawPreview = data;
          return projectSignedPreview(data, previewInput);
        }
      });
      if (preferPriority && projected.submit_context.fulfillment === "delivery" && !projected.submit_context.scheduled_time) {
        const offersPriority = (data) => {
          const options = data?.quote?.delivery_availability?.delivery_options;
          return Array.isArray(options) && options.some(
            (option) => option?.delivery_option_type === "PRIORITY"
          );
        };
        let applied = false;
        if (offersPriority(rawPreview)) {
          // The first successful preview establishes the mode. Follow-up quotes
          // omit fulfillment so checking express never repeats a cart mutation.
          const priorityInput = { ...previewInput, priority: true };
          projected = await executeCli(previewOrderArgs({ ...priorityInput, fulfillment: undefined }), {
            project: (data) => {
              const preview = projectSignedPreview(data, priorityInput);
              applied = offersPriority(data) && preview.submit_context.fulfillment === "delivery" && !preview.submit_context.scheduled_time;
              return preview;
            }
          });
          if (!applied) {
            projected = await executeCli(previewOrderArgs({ ...previewInput, fulfillment: undefined }), {
              project: (data) => projectSignedPreview(data, previewInput)
            });
          }
        }
        projected.warnings = [
          ...(projected.warnings || []),
          applied
            ? "Your express delivery preference was applied. The quoted total includes the priority fee."
            : "Express delivery is unavailable for this order; the preview uses standard delivery."
        ];
      }
      return toToolResult(projected);
    } catch (error) {
      if (
        error?.details?.code ===
          "CHECKOUT_STATE_CHANGE_IN_PROGRESS" ||
        error?.name === "DoorDashOperationError" ||
        stoppedBeforeCredentialExecution(error)
      ) {
        return toolError(error, contracts.orderPreview);
      }
      return toolError(
        new DoorDashCliError(
          "DoorDash did not confirm the preview result or final cart mode. Do not repeat the preview blindly. Call show_cart once, then preview the intended mode again only if needed.",
          {
            code: "PREVIEW_OUTCOME_UNKNOWN",
            cartUuid: input.cartUuid,
            requiresCredentialRenewal: error?.details?.requiresCredentialRenewal === true,
            cause: error instanceof Error ? error.message : String(error)
          }
        ),
        contracts.orderPreview
      );
    } finally {
      releaseCheckoutStateChange(stateChangeToken);
    }
  }

  async function preflightCartItems(input) {
    const items = [];
    const itemErrors = [];
    const needsStoreClassification = input.items.some(
      (item) =>
        !item.itemId.startsWith("i_") &&
        !item.requestedOptions?.length
    );
    let storeIsRestaurant = false;
    if (needsStoreClassification) {
      try {
        const storeDetails = await executeCli(
          storeDetailsArgs({ storeId: input.storeId }),
          { project: (data) => data }
        );
        storeIsRestaurant = rawStoreIsRestaurant(storeDetails);
      } catch {
        // Unknown vertical keeps the retail-then-restaurant fallback.
      }
    }
    const itemIdsNeedingDetails = [
      ...new Set(input.items.map((item) => item.itemId))
    ];

    const loadPreflightDetails = async (itemId, restaurantItem) => {
      const rawDetails = await executeCli(
        restaurantItem
          ? restaurantItemDetailsArgs({
              storeId: input.storeId,
              menuId: input.menuId,
              itemId
            })
          : itemDetailsArgs({
              storeId: input.storeId,
              itemId
            }),
        { project: (data) => data }
      );
      const details = rawItemDetails(rawDetails);
      return {
        ...details,
        modifier_groups: normalizeModifierGroupsForResolution(
          rawDetails?.item || rawDetails
        )
      };
    };

    const detailEntries = [];
    for (let index = 0; index < itemIdsNeedingDetails.length; index += 4) {
      detailEntries.push(
        ...await Promise.all(
          itemIdsNeedingDetails
            .slice(index, index + 4)
            .map(async (itemId) => {
              const itemRequests = input.items.filter(
                (item) => item.itemId === itemId
              );
              const restaurantItem =
                itemId.startsWith("i_") ||
                storeIsRestaurant ||
                itemRequests.some(
                  (item) => item.requestedOptions?.length
                );
              let details;
              let detailsSource;
              if (restaurantItem) {
                details = await loadPreflightDetails(itemId, true);
                detailsSource = "restaurant";
              } else {
                try {
                  details = await loadPreflightDetails(itemId, false);
                  detailsSource = "retail";
                } catch (error) {
                  if (!canRetryItemLookupOnRestaurantEndpoint(error)) {
                    throw error;
                  }
                  details = await loadPreflightDetails(itemId, true);
                  detailsSource = "restaurant";
                }

                const expectedNames = new Set(
                  itemRequests.map((item) =>
                    normalizedChoiceText(item.itemName)
                  )
                );
                if (
                  detailsSource === "retail" &&
                  !expectedNames.has(normalizedChoiceText(details.name))
                ) {
                  try {
                    const restaurantDetails =
                      await loadPreflightDetails(itemId, true);
                    if (
                      expectedNames.has(
                        normalizedChoiceText(restaurantDetails.name)
                      )
                    ) {
                      details = restaurantDetails;
                      detailsSource = "restaurant";
                    }
                  } catch {
                    // Keep the successful retail details for the name error.
                  }
                }
              }
              return [itemId, details];
            })
        )
      );
    }
    const detailsByItemId = new Map(detailEntries);

    for (const [requestIndex, requestedItem] of input.items.entries()) {
      const details = detailsByItemId.get(requestedItem.itemId);
      if (!details) {
        items.push(requestedItem);
        continue;
      }
      if (details.available === false) {
        const unavailableItem = {
          ...requestedItem,
          itemId: details.item_id || requestedItem.itemId,
          itemName: details.name || requestedItem.itemName
        };
        items.push(unavailableItem);
        itemErrors.push({
          request: {
            request_index: requestIndex,
            item_id: unavailableItem.itemId,
            item_name: unavailableItem.itemName,
            quantity: requestedItem.quantity,
            nested_options: requestedItem.nestedOptions
          },
          message:
            "This item is currently unavailable. Do not retry this item; choose a different item or use DoorDash checkout."
        });
        continue;
      }

      const hasWrongName =
        normalizedChoiceText(requestedItem.itemName) !==
        normalizedChoiceText(details.name);
      const resolution = resolveModifierSelections(
        details.modifier_groups,
        {
          requestedOptions: requestedItem.requestedOptions,
          nestedOptions: requestedItem.nestedOptions
        }
      );
      if (hasWrongName) {
        resolution.problems.push(
          `name must exactly match "${details.name}". Put all choices in requested_options or nested_options.`
        );
      }
      const resolvedItem = {
        ...requestedItem,
        itemId: details.item_id || requestedItem.itemId,
        itemName: details.name || requestedItem.itemName,
        nestedOptions: resolution.selections
      };
      items.push(resolvedItem);

      if (resolution.problems.length) {
        itemErrors.push({
          request: {
            request_index: requestIndex,
            item_id: resolvedItem.itemId,
            item_name: resolvedItem.itemName,
            quantity: requestedItem.quantity,
            nested_options: resolvedItem.nestedOptions
          },
          message: resolution.problems.join(" "),
          modifier_groups: resolution.modifier_groups
        });
      }
    }

    return { items, itemErrors };
  }

  async function addCartItems(input) {
    const writeKey = `store:${input.storeId}`;
    if (inFlightCartWrites.has(writeKey)) {
      return toolError(
        new DoorDashCliError(
          "Another cart write is already in progress for this target. Do not repeat this add. Inspect the cart after the first call finishes.",
          {
            code: "CART_WRITE_IN_PROGRESS",
            cartUuid: input.cartUuid,
            storeId: input.storeId
          }
        ),
        contracts.cart
      );
    }
    inFlightCartWrites.add(writeKey);
    let stateChangeToken;
    try {
      stateChangeToken = acquireCheckoutStateChange({
        operation: "add_cart_items",
        cartUuid: input.cartUuid,
        stateScope: "cart"
      });
      let effectiveInput = input;
      if (input.cartUuid) {
        const existingCart = await executeCli(
          showCartArgs({ cartUuid: input.cartUuid }),
          {
            project: (data) => projectWithContract(contracts.cart, data)
          }
        );
        if (existingCart.cart_uuid !== input.cartUuid) {
          throw new DoorDashCliError(
            `DoorDash returned cart ${existingCart.cart_uuid} while inspecting ${input.cartUuid}. No items were added.`,
            { code: "UPSTREAM_SCHEMA_ERROR" }
          );
        }
        if (
          existingCart.store?.store_id &&
          existingCart.store.store_id !== input.storeId
        ) {
          throw new DoorDashCliError(
            `Cart ${input.cartUuid} belongs to store ${existingCart.store.store_id}, not ${input.storeId}. No items were added.`,
            { code: "CART_STORE_MISMATCH", cartUuid: input.cartUuid }
          );
        }
        rememberProjectedMenuIds(existingCart);
        if (existingCart.menu_id) {
          effectiveInput = {
            ...input,
            menuId: existingCart.menu_id
          };
        }
      }
      const preflight = await preflightCartItems(effectiveInput);
      if (preflight.itemErrors.length) {
        const projected = projectWithContract(contracts.cart, {
          cart: { items: [] },
          item_errors: preflight.itemErrors,
          mcp_requested_items: preflight.items.map(
            (item, requestIndex) => ({
              request_index: requestIndex,
              item_id: item.itemId,
              name: item.itemName,
              quantity: item.quantity,
              nested_options: item.nestedOptions
            })
          )
        });
        return toToolResult(projected, { isError: true });
      }

      let addInput = {
        ...effectiveInput,
        items: preflight.items
      };
      if (!addInput.cartUuid) {
        const activeCarts = await inspectActiveCarts(addInput.storeId);
        const existingCart =
          activeCarts.find((cart) => cart.items.length > 0) ||
          activeCarts[0];
        if (existingCart) {
          if (existingCart.items.length === 0) {
            addInput = {
              ...addInput,
              cartUuid: existingCart.cart_uuid
            };
          } else {
            throw new DoorDashCliError(
              `An active DoorDash cart already exists at this store (${existingCart.cart_uuid}). No items were added. Call show_cart with that cart_uuid first. If it already matches the request, call create_checkout_link; otherwise ask whether to extend it using that cart_uuid or replace it with delete_cart.`,
              {
                code: "ACTIVE_CART_EXISTS",
                cartUuid: existingCart.cart_uuid
              }
            );
          }
        }
      }

      let addResult;
      try {
        addResult = await executeCli(addCartItemsArgs(addInput), {
          project: (data) => data
        });
      } catch (error) {
        if (stoppedBeforeCredentialExecution(error)) throw error;
        throw new DoorDashCliError(
          "The cart write returned an unknown outcome. Never resend this batch. Inspect the cart once to learn which lines, if any, were added.",
          {
            code: "CART_WRITE_OUTCOME_UNKNOWN",
            cartUuid: addInput.cartUuid,
            storeId: addInput.storeId,
            requiresCredentialRenewal: error?.details?.requiresCredentialRenewal === true,
            cause: error instanceof Error ? error.message : String(error)
          }
        );
      }
      let projected = projectWithContract(contracts.cart, {
        ...addResult,
        mcp_requested_items: addInput.items.map((item, requestIndex) => ({
          request_index: requestIndex,
          item_id: item.itemId,
          name: item.itemName,
          quantity: item.quantity,
          nested_options: item.nestedOptions
        }))
      });

      if (!projected.cart_uuid || projected.items.length === 0) {
        return toToolResult(projected);
      }

      try {
        const checkout = await executeCli(
          checkoutLinkArgs({ cartUuid: projected.cart_uuid }),
          {
            project: (data) =>
              projectWithContract(contracts.checkoutLink, data)
          }
        );
        projected = contracts.cart.outputSchema.parse({
          ...projected,
          checkout_url: checkout.checkout_url
        });
      } catch (error) {
        projected = contracts.cart.outputSchema.parse({
          ...projected,
          warnings: [
            ...(projected.warnings || []),
            error?.details?.requiresCredentialRenewal
              ? `Items were added. ${RENEWAL_INSTRUCTIONS} Then call create_checkout_link with this cart_uuid.`
              : "Items were added, but DoorDash did not return a checkout URL. Call create_checkout_link with this cart_uuid."
          ]
        });
      }

      return toToolResult(projected);
    } catch (error) {
      return toolError(error, contracts.cart);
    } finally {
      releaseCheckoutStateChange(stateChangeToken);
      inFlightCartWrites.delete(writeKey);
    }
  }

  async function submitOrder(input, authInfo) {
    let stateChangeToken;
    try {
      await assertCurrentPurchaseAccess(securityStore, authInfo);
      const recordedAttempt = await securityStore.getSubmissionAttempt(
        input.cartUuid
      );
      if (recordedAttempt) {
        throw new DoorDashCliError(
          "This cart already has a recorded submission attempt. Refusing to risk a duplicate charge.",
          {
            code: "SUBMISSION_ALREADY_ATTEMPTED",
            cartUuid: input.cartUuid,
            submissionStatus: recordedAttempt.status || "unknown",
            orderUuid: recordedAttempt.order_uuid || null
          }
        );
      }
      if (!validPreviewToken(previewSigningKey, input)) {
        throw new DoorDashCliError(
          "preview_token does not match the other order_submit fields. No automatic recovery is returned because the mismatched settings cannot be trusted. Call preview_order again with the user's intended fulfillment, schedule, priority, credit use, and work budget, then copy every submit_context field exactly.",
          { code: "PREVIEW_CONFIRMATION_INVALID" }
        );
      }
      stateChangeToken = acquireCheckoutStateChange({
        operation: "order_submit",
        cartUuid: input.cartUuid,
        stateScope: "cart"
      });
      const recoveryArguments = previewRecoveryArguments(input);

      const previewArgs = previewOrderArgs({
        cartUuid: input.cartUuid,
        scheduledTime: input.scheduledTime,
        fulfillment: input.fulfillment,
        priority: input.priority,
        includeWorkBenefits: true,
        selectedBudgetId: input.budgetId,
        applyCredits: input.applyCredits
      });
      const preview = await executeCli(previewArgs, {
        project: (data) => data
      });

      const projectedPreview = projectSignedPreview(preview, input);
      const previewContext = projectedPreview.submit_context;
      if (
        previewContext.preview_token !== input.previewToken
      ) {
        throw new DoorDashCliError(
          "The cart contents, total, address, fulfillment, schedule, priority, credit use, PIN requirement, or selected work budget changed since confirmation. Review and confirm the new preview before submitting.",
          {
            code: "ORDER_PREVIEW_CHANGED",
            cartUuid: input.cartUuid,
            previewArguments: recoveryArguments
          }
        );
      }
      if (
        previewContext.pin_handoff_required &&
        input.pinHandoffAcknowledged !== true
      ) {
        throw new DoorDashCliError(
          "This delivery requires handing a PIN to the Dasher. Ask the user to accept that requirement, then submit with pin_handoff_acknowledged=true.",
          {
            code: "PIN_HANDOFF_CONFIRMATION_REQUIRED",
            cartUuid: input.cartUuid
          }
        );
      }

      validateWorkPayment(input, preview, recoveryArguments);
      if (
        !input.teamId &&
        input.paymentConfirmation.type === "card"
      ) {
        const paymentMethods = await executeCli(listPaymentMethodsArgs(), {
          project: (data) => data
        });
        validateCardPayment(input, paymentMethods);
      }

      await assertCurrentPurchaseAccess(securityStore, authInfo);
      if (!await securityStore.beginSubmission(input.cartUuid)) {
        const attempt = await securityStore.getSubmissionAttempt(input.cartUuid);
        throw new DoorDashCliError(
          "This cart already has a recorded submission attempt. Refusing to risk a duplicate charge.",
          {
            code: "SUBMISSION_ALREADY_ATTEMPTED",
            cartUuid: input.cartUuid,
            submissionStatus: attempt?.status || "unknown",
            orderUuid: attempt?.order_uuid || null
          }
        );
      }

      let submitted;
      try {
        submitted = await executeCli(submitOrderArgs(input), {
          allowPurchases: true,
          project: (data) => data
        });
      } catch (error) {
        await securityStore.finishSubmission(input.cartUuid, {
          status: "unknown",
          errorMessage: error instanceof Error ? error.message : String(error)
        });
        const upstreamCode =
          error?.details?.data?.error_reason ||
          error?.details?.data?.error?.code ||
          error?.details?.data?.structuredContent?.error_reason ||
          error?.details?.data?.structuredContent?.error?.code ||
          error?.details?.code;
        if (upstreamCode === "AGENTIC_RESTRICTED_ITEM_NOT_ALLOWED") {
          throw new DoorDashCliError(
            "DoorDash rejected agentic submission because this cart requires browser verification. Do not submit it again through MCP; finish through the checkout link.",
            {
              code: upstreamCode,
              cartUuid: input.cartUuid,
              requiresCredentialRenewal: error?.details?.requiresCredentialRenewal === true,
            cause: error instanceof Error ? error.message : String(error)
            }
          );
        }
        throw new DoorDashCliError(
          "Order submission returned an unknown outcome. Never submit this cart again. Check order history once.",
          {
            code: "SUBMISSION_OUTCOME_UNKNOWN",
            cartUuid: input.cartUuid,
            requiresCredentialRenewal: error?.details?.requiresCredentialRenewal === true,
            cause: error instanceof Error ? error.message : String(error)
          }
        );
      }

      const orderUuid = orderUuidFromSubmit(submitted);
      const submittedSuccess =
        submitted?.success === true ||
        String(submitted?.success || "").trim().toLowerCase() === "true"
          ? true
          : submitted?.success === false ||
              String(submitted?.success || "").trim().toLowerCase() ===
                "false"
            ? false
            : undefined;
      if (submittedSuccess === false) {
        await securityStore.finishSubmission(input.cartUuid, {
          status: "failed",
          orderUuid,
          errorMessage:
            submitted.error_message || submitted.message || "Submission failed."
        });
        throw new DoorDashCliError(
          `${submitted.error_message || submitted.message || "Order submission failed."} This cart cannot be submitted again through MCP; finish in browser checkout or create a new cart.`,
          {
            code: "SUBMISSION_REJECTED",
            cartUuid: input.cartUuid
          }
        );
      }
      if (submittedSuccess !== true || !orderUuid) {
        await securityStore.finishSubmission(input.cartUuid, {
          status: "unknown",
          orderUuid,
          errorMessage:
            "DoorDash did not return explicit success with an order UUID."
        });
        throw new DoorDashCliError(
          "Order submission returned an ambiguous response without explicit success and an order UUID. Never submit this cart again. Check order history once.",
          {
            code: "SUBMISSION_OUTCOME_UNKNOWN",
            cartUuid: input.cartUuid
          }
        );
      }

      await securityStore.finishSubmission(input.cartUuid, {
        status: "accepted",
        orderUuid
      });

      let finalStatus = null;
      let statusWarning = null;
      if (orderUuid) {
        try {
          for (let attempt = 0; attempt < 5; attempt += 1) {
            const statusResult = await executeCli(
              orderStatusArgs({ orderUuid }),
              {
                project: (data) => {
                  projectWithContract(contracts.orderStatus, data);
                  return data;
                }
              }
            );
            finalStatus = statusResult;
            const status = statusValue(statusResult);
            if (classifyOrderStatus(status).terminal) {
              break;
            }
            if (status !== "pending") {
              break;
            }
            await pollDelay(1_000);
          }
        } catch (error) {
          statusWarning = `DoorDash accepted the submission, but status verification failed: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }
      } else {
        statusWarning =
          "DoorDash accepted the submission without returning an order UUID. Check order history before taking any further action.";
      }

      const terminalStatus = statusValue(finalStatus);
      if (terminalStatus) {
        await securityStore.finishSubmission(input.cartUuid, {
          status: terminalStatus,
          orderUuid
        });
      }

      const classification = classifyOrderStatus(terminalStatus);
      const warning = statusWarning ||
        (classification.failed || terminalStatus === "action_required"
          ? "The order needs attention or did not complete. Follow the returned status instructions; do not submit it again."
          : classification.created
            ? null
            : "The order was accepted and is still pending after five status checks. Report it as pending; do not poll again in this request.");
      const projected = projectWithContract(contracts.orderSubmit, {
        submitted,
        preview,
        finalStatus,
        orderUuid,
        terminalStatus,
        tipCents: input.tipCents,
        payment: input.paymentConfirmation,
        warning
      });
      return toToolResult(projected);
    } catch (error) {
      return toolError(error, contracts.orderSubmit);
    } finally {
      releaseCheckoutStateChange(stateChangeToken);
    }
  }

  async function assertAuthAccess(token) {
    if (!await securityStore.verifyToken(token)) {
      throw new DoorDashCliError("Unknown or revoked MCP token.", { code: "MCP_ACCESS_REVOKED" });
    }
  }

  async function saveDoorDashCredential(accessToken, beforeCommit) {
    const stateChangeToken = acquireCheckoutStateChange({
      operation: "doordash_auth",
      stateScope: "account"
    });
    try {
      const result = await credentials.replace(accessToken, { beforeCommit });
      knownMenuIdsByStore.clear();
      return result;
    } finally {
      releaseCheckoutStateChange(stateChangeToken);
    }
  }

  const browserSignIn = createBrowserSignIn({
    browserUrl,
    assertAccess: assertAuthAccess,
    saveCredential: saveDoorDashCredential,
    timeoutMs: cliTimeoutMs,
    runTokenExport
  });

  async function doordashAuth(input, authInfo) {
    const assertCurrentAccess = () => assertAuthAccess(authInfo?.token);
    try {
      await assertCurrentAccess();
      const result = input.access_token === undefined
        ? await credentials.status()
        : await saveDoorDashCredential(input.access_token, assertCurrentAccess);
      if (input.start_browser_sign_in) {
        result.sign_in_url = await browserSignIn.start(authInfo.token);
        result.message = "Open the link in your browser and complete DoorDash sign-in within 10 minutes. Then check doordash_auth again.";
      }
      return toToolResult(projectWithContract(contracts.credentials, result));
    } catch (error) {
      return toolError(error, contracts.credentials);
    }
  }

  function createDoorDashServer(factoryContext = {}) {
    const authInfo = factoryContext.authInfo;
    const server = new McpServer({
      name: "doordash-cli",
      version: SERVER_VERSION
    }, { instructions });

    registerDoorDashTools(server, {
      authInfo,
      formatInstructions,
      doordashAuth: (input) => doordashAuth(input, authInfo),
      addCartItems,
      findItems,
      getItemDetails,
      getMenu,
      previewOrder: (input) => previewOrder(input, authInfo),
      removeCartItem,
      reorder,
      invoke: (args, options) => invoke(args, options, authInfo),
      invokeAtDefaultAddress: (input, buildArgs) =>
        invokeAtDefaultAddress(input, buildArgs, authInfo),
      submitOrder: (input) => submitOrder(input, authInfo)
    });

    return server;
  }

  const mcpHandler = createMcpHandler(createDoorDashServer);
  const nodeHandler = toNodeHandler(mcpHandler);
  const app = express();
  app.use(express.json());
  const adminAuth = createAdminAuth({
    accessToken: adminAccessToken
  });
  const bearerAuth = requireBearerAuth({
    verifier: createTokenVerifier(securityStore),
    requiredScopes: ["doordash:tools"]
  });

  app.use(applySecurityHeaders);

  app.get(["/healthz", "/health/live"], (_req, res) => {
    res.json({
      ok: true,
      service: "doordash-cli-mcp",
      version: SERVER_VERSION
    });
  });

  app.get("/health/ready", async (_req, res) => {
    try {
      const healthy = await securityStore.checkHealth();
      res.status(healthy ? 200 : 503).json({ ok: Boolean(healthy) });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  app.all("/mcp", bearerAuth, (req, res) => {
    res.set("Cache-Control", "no-store");
    void nodeHandler(req, res, req.body);
  });

  app.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  app.get(["/styles.css", "/auth/doordash/styles.css"], (_req, res) => {
    res.sendFile(STYLES_PATH);
  });
  app.use(browserSignIn.router);

  app.get("/login.js", (_req, res) => {
    res.sendFile(LOGIN_SCRIPT_PATH);
  });

  app.get("/login", adminAuth.redirectAuthenticated, (_req, res) => {
    res.sendFile(LOGIN_PATH);
  });

  app.post("/api/admin/session", requireJson, adminAuth.login);
  app.delete(
    "/api/admin/session",
    adminAuth.requireAdmin,
    adminAuth.logout
  );

  app.use(adminAuth.requireAdmin);

  app.get("/api/status", async (_req, res) => {
    const counts = await securityStore.getTokenCounts();
    res.json({
      ok: true,
      service: "doordash-cli-mcp",
      version: SERVER_VERSION,
      transport: "streamable-http",
      startedAt: startedAt.toISOString(),
      uptimeSeconds: Math.floor((Date.now() - startedAt.getTime()) / 1_000),
      activityCount: activityLog.size,
      activityCapacity: 100,
      mcpAuthRequired: true,
      activeTokenCount: counts.activeTokenCount,
      purchaseTokenCount: counts.purchaseTokenCount
    });
  });

  app.get("/api/tokens", async (_req, res) => {
    res.json({
      tokens: await securityStore.listTokens()
    });
  });

  app.get("/api/preferences", async (_req, res) => {
    try {
      res.json(await securityStore.getOrderPreferences());
    } catch {
      res.status(503).json({ error: "Order preferences are unavailable." });
    }
  });

  app.patch("/api/preferences", requireJson, async (req, res) => {
    const parsed = z.strictObject({ preferPriority: z.boolean() }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "preferPriority must be a boolean." });
      return;
    }
    try {
      res.json(await securityStore.setOrderPreferences(parsed.data));
    } catch {
      res.status(503).json({ error: "Order preferences could not be saved." });
    }
  });

  app.post("/api/tokens", requireJson, async (req, res) => {
    const parsed = z
      .object({
        name: z.string().min(1).max(80),
        allowPurchases: z.boolean().default(false)
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid token request.",
        issues: parsed.error.issues
      });
      return;
    }

    const token = await securityStore.createToken(parsed.data);
    res.status(201).json(token);
  });

  app.patch("/api/tokens/:id", requireJson, async (req, res) => {
    const parsed = z
      .object({
        allowPurchases: z.boolean()
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid token update.",
        issues: parsed.error.issues
      });
      return;
    }

    const updated = await securityStore.setPurchaseAccess(
      req.params.id,
      parsed.data.allowPurchases
    );
    if (!updated) {
      res.status(404).json({ error: "Token not found." });
      return;
    }

    mcpHandler.notify.toolsChanged();
    res.json({
      updated: true,
      tokens: await securityStore.listTokens()
    });
  });

  app.delete("/api/tokens/:id", async (req, res) => {
    const revoked = await securityStore.revokeToken(req.params.id);
    if (!revoked) {
      res.status(404).json({ error: "Token not found." });
      return;
    }

    mcpHandler.notify.toolsChanged();
    res.json({ revoked: true });
  });

  app.get("/activity", (req, res) => {
    const requestedLimit = Number.parseInt(String(req.query.limit || "100"), 10);
    const limit = Number.isInteger(requestedLimit) ? requestedLimit : 100;
    res.json({
      count: activityLog.size,
      entries: activityLog.list(limit)
    });
  });

  app.use(
    express.static(PUBLIC_DIR, {
      etag: true,
      index: "index.html",
      maxAge: 0
    })
  );

  return {
    app,
    activityLog,
    mcpHandler,
    closeBrowserSignIn: browserSignIn.close
  };
}
