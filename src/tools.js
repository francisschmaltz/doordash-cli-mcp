import * as z from "zod/v4";

import {
  addCartItemsArgs,
  buildGroceryListArgs,
  checkoutLinkArgs,
  deleteCartArgs,
  findNearbyStoresArgs,
  listAddressesArgs,
  listCartsArgs,
  listOrdersArgs,
  listPaymentMethodsArgs,
  orderStatusArgs,
  receiptArgs,
  searchRestaurantsArgs,
  setAddressArgs,
  showCartArgs,
  storeDetailsArgs
} from "./command-args.js";
import { hasPurchaseAccess } from "./auth.js";
import {
  ORDER_HISTORY_LIMIT,
  publicOutputSchemaForTool,
  toOrderReceiptBatchResult
} from "./response-contract.js";

const idSchema = z.string().min(1).max(128);
const fulfillmentSchema = z.enum(["delivery", "pickup"]);
const verticalSchema = z.enum([
  "grocery",
  "alcohol",
  "convenience",
  "pets",
  "retail",
  "nv"
]);

const legacyInputAliases = [
  ["address_id", ["addressId"]],
  ["store_id", ["storeId"]],
  ["menu_id", ["menuId"]],
  ["option_queries", ["optionQueries"]],
  ["item_id", ["itemId"]],
  ["cart_uuid", ["cartUuid"]],
  ["cart_item_id", ["cartItemId"]],
  ["replacement_cart_item_id", ["replacementCartItemId"]],
  ["confirm_delete_without_replacement", ["confirmDeleteWithoutReplacement"]],
  ["order_uuid", ["orderUuid"]],
  ["scheduled_time", ["scheduledTime"]],
  ["budget_id", ["budgetId", "selected_budget_id", "selectedBudgetId"]],
  ["team_id", ["teamId"]],
  ["team_account_id", ["teamAccountId"]],
  ["expense_code", ["expenseCode"]],
  ["expense_notes", ["expenseNotes"]],
  ["desired_merchant_name", ["desiredMerchantName"]],
  ["include_work_benefits", ["includeWorkBenefits"]],
  ["apply_credits", ["applyCredits"]],
  ["group_cart", ["groupCart"]],
  ["spend_limit", ["spendLimit"]],
  ["expected_delivery_address", ["expectedDeliveryAddress"]],
  ["preview_token", ["previewToken"]],
  ["tip_confirmed", ["tipConfirmed"]],
  ["payment_confirmation", ["paymentConfirmation"]],
  ["pin_handoff_required", ["pinHandoffRequired"]],
  ["pin_handoff_acknowledged", ["pinHandoffAcknowledged"]]
];

const internalInputNames = [
  ["address_id", "addressId"],
  ["store_id", "storeId"],
  ["menu_id", "menuId"],
  ["option_queries", "optionQueries"],
  ["item_id", "itemId"],
  ["cart_uuid", "cartUuid"],
  ["cart_item_id", "cartItemId"],
  ["replacement_cart_item_id", "replacementCartItemId"],
  ["confirm_delete_without_replacement", "confirmDeleteWithoutReplacement"],
  ["order_uuid", "orderUuid"],
  ["scheduled_time", "scheduledTime"],
  ["budget_id", "budgetId"],
  ["team_id", "teamId"],
  ["team_account_id", "teamAccountId"],
  ["expense_code", "expenseCode"],
  ["expense_notes", "expenseNotes"],
  ["desired_merchant_name", "desiredMerchantName"],
  ["include_work_benefits", "includeWorkBenefits"],
  ["apply_credits", "applyCredits"],
  ["group_cart", "groupCart"],
  ["expected_delivery_address", "expectedDeliveryAddress"],
  ["preview_token", "previewToken"],
  ["tip_confirmed", "tipConfirmed"],
  ["payment_confirmation", "paymentConfirmation"],
  ["pin_handoff_required", "pinHandoffRequired"],
  ["pin_handoff_acknowledged", "pinHandoffAcknowledged"]
];

function sameInputValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function canonicalObject(shape, extraAliases = []) {
  const aliases = [...legacyInputAliases, ...extraAliases].filter(
    ([canonicalName]) => Object.hasOwn(shape, canonicalName)
  );
  return z.preprocess((value, context) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return value;
    }
    const normalized = { ...value };
    for (const [canonicalName, aliasNames] of aliases) {
      const supplied = [
        [canonicalName, normalized[canonicalName]],
        ...aliasNames.map((aliasName) => [aliasName, normalized[aliasName]])
      ].filter(([, aliasValue]) => aliasValue !== undefined);
      if (
        supplied.length > 1 &&
        supplied.some(([, aliasValue]) =>
          !sameInputValue(aliasValue, supplied[0][1])
        )
      ) {
        context.addIssue({
          code: "custom",
          path: [canonicalName],
          message: `${supplied.map(([name]) => name).join(", ")} must match when more than one is provided.`
        });
        return z.NEVER;
      }
      if (normalized[canonicalName] === undefined && supplied.length) {
        normalized[canonicalName] = supplied[0][1];
      }
      for (const aliasName of aliasNames) {
        delete normalized[aliasName];
      }
    }
    return normalized;
  }, z.strictObject(shape));
}

function normalizeToolInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  const normalized = { ...input };
  for (const [canonicalName, internalName] of internalInputNames) {
    if (
      normalized[internalName] === undefined &&
      normalized[canonicalName] !== undefined
    ) {
      normalized[internalName] = normalized[canonicalName];
    }
  }
  if (Array.isArray(normalized.items)) {
    normalized.items = normalized.items.map((value) => ({
      ...value,
      itemId: value.item_id,
      itemName: value.name,
      requestedOptions: value.requested_options,
      nestedOptions: value.nested_options
    }));
  }
  if (
    normalized.paymentConfirmation &&
    typeof normalized.paymentConfirmation === "object"
  ) {
    normalized.paymentConfirmation = {
      ...normalized.paymentConfirmation,
      budgetName:
        normalized.paymentConfirmation.budgetName ??
        normalized.paymentConfirmation.name
    };
  }
  normalized.selectedBudgetId = normalized.budget_id;
  if (normalized.expected_total_before_tip !== undefined) {
    normalized.expectedTotalBeforeTipCents = Math.round(
      normalized.expected_total_before_tip * 100
    );
  }
  if (normalized.tip !== undefined) {
    normalized.tipCents = Math.round(normalized.tip * 100);
  }
  if (normalized.spend_limit !== undefined) {
    normalized.spendLimitCents = Math.round(normalized.spend_limit * 100);
  }
  return normalized;
}

const selectedCartOptionSchema = z.lazy(() =>
  canonicalObject(
    {
      option_id: idSchema.describe(
        "Copy option_id from item details or item_errors."
      ),
      name: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe("Optional copied option name."),
      quantity: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(1)
        .describe("Selection count; defaults to one."),
      options: z
        .array(selectedCartOptionSchema)
        .max(50)
        .optional()
        .describe("Selections from this option's nested groups.")
    },
    [["option_id", ["optionId", "id"]]]
  ).refine((option) => !option.option_id.startsWith("e_"), {
    message:
      "option_id must identify a selectable option, not a modifier group."
  })
);

const requestedCartOptionSchema = z
  .strictObject({
    name: z
      .string()
      .min(1)
      .max(300)
      .describe(
        "Exact returned option name. Use a qualified error candidate such as Sauce Ranch when needed."
      ),
    quantity: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Selection count; omit for one."),
    option_id: idSchema
      .optional()
      .describe(
        "Copy option_id to disambiguate duplicate names. Pair reused IDs with the qualified returned name."
      )
  })
  .refine(
    (option) =>
      option.option_id === undefined || !option.option_id.startsWith("e_"),
    {
      message:
        "option_id must identify a selectable option, not a modifier group."
    }
  );

const cartItemSchema = canonicalObject(
  {
    item_id: idSchema.describe(
      "Copy item_id from a DoorDash response."
    ),
    name: z
      .string()
      .min(1)
      .max(500)
      .describe("Copy the item's exact name, without choices."),
    quantity: z.number().int().min(1).max(10_000).default(1),
    requested_options: z
      .array(requestedCartOptionSchema)
      .max(50)
      .optional()
      .describe(
        "Restaurant choices by exact name. quantity repeats a choice; option_id resolves ambiguity. Ask about multiple item_error candidates."
      ),
    nested_options: z
      .array(selectedCartOptionSchema)
      .max(100)
      .optional()
      .describe(
        "Selected option_id tree. Include every required group; never send group IDs."
      )
  },
  [
    ["name", ["item_name", "itemName"]],
    ["requested_options", ["requestedOptions"]],
    ["nested_options", ["nestedOptions"]]
  ]
);

const previewOptionsSchema = {
  scheduled_time: z.string().datetime({ offset: true }).optional(),
  fulfillment: fulfillmentSchema
    .optional()
    .describe(
      "Optional. Omit to preserve the cart's current mode; passing delivery or pickup changes it."
    ),
  priority: z.boolean().optional().describe(
    "Omit to use the admin's express delivery preference when available. Set false only when the user asks for standard delivery; set true to request express explicitly. Copy the returned submit_context.priority into order_submit."
  ),
  include_work_benefits: z
    .boolean()
    .default(true)
    .describe("Keep true to return any eligible work budgets."),
  budget_id: idSchema
    .optional()
    .describe(
      "For work payment, pass the chosen budget_id when known. Omit it on the first preview if you need to list eligible budgets."
    ),
  apply_credits: z.boolean().default(true)
};

const workBudgetConfirmationSchema = z.strictObject({
  type: z.literal("work_budget"),
  name: z
    .string()
    .min(1)
    .max(300)
    .describe(
      "Copy name from preview_order work_benefits.eligible_budgets."
    )
});

function orderSubmitInputSchema(shape) {
  return z.preprocess((value, context) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return value;
    }
    const normalized = { ...value };
    const paymentValues = [
      ["payment_confirmation", normalized.payment_confirmation],
      ["paymentConfirmation", normalized.paymentConfirmation]
    ].filter(([, paymentValue]) => paymentValue !== undefined);
    if (
      paymentValues.length > 1 &&
      !sameInputValue(paymentValues[0][1], paymentValues[1][1])
    ) {
      context.addIssue({
        code: "custom",
        path: ["payment_confirmation"],
        message:
          "payment_confirmation and paymentConfirmation must match when both are provided."
      });
      return z.NEVER;
    }
    if (
      paymentValues.length &&
      paymentValues[0][1] !== null &&
      typeof paymentValues[0][1] === "object" &&
      !Array.isArray(paymentValues[0][1])
    ) {
      const payment = { ...paymentValues[0][1] };
      if (payment.type === "work_budget") {
        const names = [
          ["name", payment.name],
          ["budget_name", payment.budget_name],
          ["budgetName", payment.budgetName]
        ].filter(([, nameValue]) => nameValue !== undefined);
        if (
          names.length > 1 &&
          names.some(([, nameValue]) => nameValue !== names[0][1])
        ) {
          context.addIssue({
            code: "custom",
            path: ["payment_confirmation", "name"],
            message:
              "name, budget_name, and budgetName must match when more than one is provided."
          });
          return z.NEVER;
        }
        payment.name = names[0]?.[1];
        delete payment.budget_name;
        delete payment.budgetName;
      }
      normalized.payment_confirmation = payment;
      delete normalized.paymentConfirmation;
    }
    for (const [canonicalName, legacyName] of [
      ["expected_total_before_tip", "expectedTotalBeforeTipCents"],
      ["tip", "tipCents"]
    ]) {
      const legacyCents = normalized[legacyName];
      if (legacyCents === undefined) {
        continue;
      }
      const legacyDollars = Number(legacyCents) / 100;
      if (
        normalized[canonicalName] !== undefined &&
        normalized[canonicalName] !== legacyDollars
      ) {
        context.addIssue({
          code: "custom",
          path: [canonicalName],
          message: `${canonicalName} and ${legacyName} must represent the same amount.`
        });
        return z.NEVER;
      }
      normalized[canonicalName] = legacyDollars;
      delete normalized[legacyName];
    }
    return normalized;
  }, canonicalObject(shape));
}

function cartInputSchema(shape) {
  return z.preprocess((value, context) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return value;
    }
    const normalized = { ...value };
    const legacyValues = [
      ["spend_limit_cents", normalized.spend_limit_cents],
      ["spendLimitCents", normalized.spendLimitCents]
    ].filter(([, legacyValue]) => legacyValue !== undefined);
    if (legacyValues.length) {
      const legacyDollars = Number(legacyValues[0][1]) / 100;
      if (
        legacyValues.some(([, legacyValue]) =>
          Number(legacyValue) / 100 !== legacyDollars
        ) ||
        (normalized.spend_limit !== undefined &&
          normalized.spend_limit !== legacyDollars)
      ) {
        context.addIssue({
          code: "custom",
          path: ["spend_limit"],
          message:
            "spend_limit and legacy spend-limit fields must represent the same amount."
        });
        return z.NEVER;
      }
      normalized.spend_limit = legacyDollars;
    }
    delete normalized.spend_limit_cents;
    delete normalized.spendLimitCents;
    return normalized;
  }, canonicalObject(shape));
}

function orderReferenceSchema() {
  return canonicalObject({
    order_uuid: idSchema.describe(
      "Copy order_uuid exactly from list_orders or order_submit."
    )
  });
}

function orderUuidFromInput(input) {
  return input.order_uuid;
}

function annotations({
  readOnly,
  destructive = false,
  idempotent = readOnly
}) {
  return {
    readOnlyHint: readOnly,
    destructiveHint: destructive,
    idempotentHint: idempotent,
    openWorldHint: true
  };
}

export function registerDoorDashTools(server, context) {
  const { formatInstructions } = context;
  function readReceipt(orderUuid) {
    return context.invoke(receiptArgs({ orderUuid }), {
      transform: (data) => ({ ...data, mcp_order_uuid: orderUuid })
    });
  }

  function register(name, config, handler) {
    return server.registerTool(
      name,
      {
        ...config,
        description: formatInstructions ? formatInstructions(config.description) : config.description,
        outputSchema: publicOutputSchemaForTool(name)
      },
      async (input, ...args) => {
        const result = await handler(normalizeToolInput(input), ...args);
        if (!formatInstructions || result.content?.[0]?.type !== "text") return result;
        const [summary, ...rest] = result.content;
        return {
          ...result,
          content: [{ ...summary, text: formatInstructions(summary.text) }, ...rest]
        };
      }
    );
  }

  register(
    "doordash_auth",
    {
      title: "DoorDash Authentication",
      description:
        "Check DoorDash sign-in or start browser sign-in. If sign-in is missing or expired, call with start_browser_sign_in: true and show the returned link to the user. They complete sign-in in the browser. Then call with no arguments to check status. After renewal, inspect any write already attempted before continuing; never resubmit a recorded order attempt.",
      inputSchema: canonicalObject({
        start_browser_sign_in: z.literal(true).optional().describe(
          "Start a browser sign-in session and return its link."
        ),
        access_token: z.string().min(1).max(65_536).optional().describe(
          "Manual fallback for a user-supplied dd-cli export-token value. Use separately from browser sign-in."
        )
      }).refine((input) => !(input.start_browser_sign_in && input.access_token !== undefined), {
        message: "Choose browser sign-in or provide an exported access token."
      }),
      annotations: annotations({ readOnly: false, idempotent: false })
    },
    async (input) => context.doordashAuth(input)
  );

  register(
    "list_addresses",
    {
      title: "List DoorDash Addresses",
      description:
        "List saved delivery addresses and identify the account-wide default. Address data is sensitive.",
      inputSchema: canonicalObject({}),
      annotations: annotations({ readOnly: true })
    },
    async () => context.invoke(listAddressesArgs())
  );

  register(
    "set_default_address",
    {
      title: "Set Default DoorDash Address",
      description:
        "Set the account-wide default address. Copy address_id from list_addresses and use the exact confirmation text. This changes searches, previews, and future DoorDash checkouts.",
      inputSchema: canonicalObject({
        address_id: idSchema.describe("Copy address_id from list_addresses."),
        confirmation: z.literal("SET DEFAULT ADDRESS")
      }),
      annotations: annotations({
        readOnly: false,
        idempotent: true
      })
    },
    async (input) =>
      context.invoke(setAddressArgs(input), {
        transform: (data) => ({
          ...data,
          address_id: data?.address_id || input.addressId
        }),
        stateMutation: {
          operation: "set_default_address",
          stateScope: "address"
        },
        mutationOutcome: {
          code: "ADDRESS_MUTATION_OUTCOME_UNKNOWN",
          message:
            "DoorDash did not confirm whether the default address changed. Do not repeat the update. Call list_addresses once and inspect is_default.",
          addressId: input.addressId,
          stateScope: "address"
        }
      })
  );

  register(
    "build_grocery_list",
    {
      title: "Build DoorDash Grocery List",
      description:
        "Resolve a complete grocery or household shopping list into products. This is stateless and does not create a cart.",
      inputSchema: canonicalObject({
        items: z
          .array(
            z.strictObject({
              name: z.string().min(1).max(300),
              quantity: z.number().positive().max(10_000).optional()
            })
          )
          .min(1)
          .max(20),
        store_id: idSchema
          .optional()
          .describe("Optional store_id from find_nearby_stores."),
        desired_merchant_name: z.string().min(1).max(300).optional(),
        servings: z.number().int().min(1).max(1_000).optional()
      }),
      annotations: annotations({ readOnly: true })
    },
    async (input) => context.invoke(buildGroceryListArgs(input))
  );

  register(
    "find_items",
    {
      title: "Find DoorDash Grocery or Retail Products",
      description:
        "Search a grocery or retail store. For restaurant food, use get_menu with store_id.",
      inputSchema: canonicalObject({
        store_id: idSchema.describe(
          "Copy a non-restaurant store_id from a store result."
        ),
        queries: z.array(z.string().min(1).max(300)).min(1).max(10)
      }),
      annotations: annotations({ readOnly: true })
    },
    async (input) => context.findItems(input)
  );

  register(
    "find_nearby_stores",
    {
      title: "Find Nearby DoorDash Stores",
      description:
        "Discover non-restaurant stores using the account-wide default address, resolved automatically. Choose grocery, alcohol, convenience, pets, or retail; nv means all non-restaurant types.",
      inputSchema: canonicalObject({
        vertical: verticalSchema,
        max: z.number().int().min(1).max(100).default(25)
      }),
      annotations: annotations({ readOnly: true })
    },
    async (input) =>
      context.invokeAtDefaultAddress(input, findNearbyStoresArgs)
  );

  register(
    "get_item_details",
    {
      title: "Get DoorDash Item Details",
      description:
        "Look up missing item, pricing, or option details. IDs prefixed i_ and bare IDs paired with a restaurant menu_id use restaurant modifiers; other IDs use retail lookup. An omitted menu_id stays omitted. Use option_queries for compact matching paths. add_cart_items verifies items when you already have the details it needs.",
      inputSchema: canonicalObject({
        store_id: idSchema.describe(
          "Copy store_id from the search, menu, or item-search result."
        ),
        item_id: idSchema.describe(
          "Copy item_id from get_menu, find_items, or list_orders."
        ),
        menu_id: idSchema
          .optional()
          .describe(
            "Restaurant menu_id from a menu, order, cart, or reorder; routes bare history IDs."
          ),
        option_queries: z
          .array(z.string().min(1).max(300))
          .min(1)
          .max(10)
          .optional()
          .describe(
            "Option names to find; returns bounded paths and ambiguities."
          )
      }),
      annotations: annotations({ readOnly: true })
    },
    async (input) => context.getItemDetails(input)
  );

  register(
    "get_menu",
    {
      title: "Get DoorDash Restaurant Menu",
      description:
        "Return the complete restaurant menu for store_id, including its authoritative menu_id for item-detail and cart handoff. This makes exactly one read-only DoorDash menu call and never reads or changes cart state.",
      inputSchema: canonicalObject({
        store_id: idSchema.describe(
          "Copy store_id from search_restaurants or get_store_details."
        )
      }),
      annotations: annotations({ readOnly: true })
    },
    async (input) => context.getMenu(input)
  );

  register(
    "search_restaurants",
    {
      title: "Search DoorDash Restaurants",
      description:
        "Find nearby restaurants using the account-wide default saved DoorDash address, resolved automatically.",
      inputSchema: canonicalObject({
        query: z.string().min(1).max(500),
        limit: z.number().int().min(1).max(50).default(10)
      }),
      annotations: annotations({ readOnly: true })
    },
    async (input) =>
      context.invokeAtDefaultAddress(input, searchRestaurantsArgs)
  );

  register(
    "get_store_details",
    {
      title: "Get DoorDash Store Details",
      description:
        "Return store metadata, address, and fulfillment capabilities.",
      inputSchema: canonicalObject({
        store_id: idSchema.describe(
          "Copy store_id from search_restaurants or find_nearby_stores."
        )
      }),
      annotations: annotations({ readOnly: true })
    },
    async (input) => context.invoke(storeDetailsArgs(input))
  );

  register(
    "add_cart_items",
    {
      title: "Add DoorDash Cart Items",
      description:
        "Add the complete requested batch once. Copy store_id, menu_id, item_id, and exact item name from results you already have. The server checks the items and cart. Put choices in structured requested_options or nested_options; use option_id when a name is ambiguous and repeated choices with quantity. Satisfy every required modifier group. A preflight error makes no cart change; fix it, then retry once. A partial-add result may have written items; never resend. For a matching cart, go to preview_order. Call create_checkout_link only when browser checkout is needed.",
      inputSchema: cartInputSchema({
          store_id: idSchema.describe(
            "Copy store_id from get_menu, build_grocery_list, or get_item_details."
          ),
          menu_id: idSchema.describe(
            "Copy a known menu_id. For a retail search result without one, get it from get_item_details."
          ),
          items: z
            .array(cartItemSchema)
            .min(1)
            .max(20)
            .describe(
              "Up to 20 lines. Split different options; quantity repeats identical lines."
            ),
          cart_uuid: idSchema
            .optional()
            .describe("Copy the known cart_uuid when extending a cart. The server checks it before adding items."),
          fulfillment: fulfillmentSchema
            .optional()
            .describe(
              "Optional. Omit to preserve an existing cart's mode; pass delivery or pickup only when explicitly chosen."
            ),
          group_cart: z.boolean().default(false),
          spend_limit: z
            .number()
            .min(0.01)
            .max(21_474_836.47)
            .multipleOf(0.01)
            .describe(
              "Per-person group-cart limit in dollars. Requires group_cart=true and no cart_uuid."
            )
            .optional()
        })
        .refine(
          (value) =>
            value.spend_limit === undefined ||
            (value.group_cart && value.cart_uuid === undefined),
          {
            message:
              "spend_limit requires group_cart=true and cannot extend an existing cart_uuid."
          }
        ),
      annotations: annotations({
        readOnly: false,
        idempotent: false
      })
    },
    async (input) => context.addCartItems(input)
  );

  register(
    "delete_cart",
    {
      title: "Delete DoorDash Cart",
      description:
        "Permanently empty an open cart only after the user explicitly chooses replacement. Copy cart_uuid from show_cart and use the exact confirmation text.",
      inputSchema: canonicalObject({
        cart_uuid: idSchema.describe(
          "Copy cart_uuid from list_carts or show_cart."
        ),
        confirmation: z.literal("DELETE CART")
      }),
      annotations: annotations({
        readOnly: false,
        destructive: true,
        idempotent: false
      })
    },
    async (input) =>
      context.invoke(deleteCartArgs(input), {
        transform: (data) => ({
          ...data,
          cart_uuid: data?.cart_uuid || input.cartUuid
        }),
        stateMutation: {
          operation: "delete_cart",
          cartUuid: input.cartUuid,
          stateScope: "cart"
        },
        mutationOutcome: {
          code: "CART_MUTATION_OUTCOME_UNKNOWN",
          message:
            "DoorDash did not confirm whether the cart was deleted. Do not call delete_cart again. Call show_cart once with this cart_uuid; a not-found result confirms deletion.",
          cartUuid: input.cartUuid,
          stateScope: "cart"
        }
      })
  );

  register(
    "list_carts",
    {
      title: "List DoorDash Carts",
      description:
        "List up to 25 active unsubmitted carts and 10 lines per cart, optionally filtered by store. add_cart_items checks automatically; use this only to inspect or recover. Use show_cart when you need detail missing from the list.",
      inputSchema: canonicalObject({
        store_id: idSchema.optional().describe("Optional store_id filter.")
      }),
      annotations: annotations({ readOnly: true })
    },
    async (input) => context.invoke(listCartsArgs(input))
  );

  register(
    "remove_cart_item",
    {
      title: "Remove DoorDash Cart Item",
      description:
        "Remove one line and return the hydrated cart. For replacement, add it first and pass replacement_cart_item_id; both lines must exist. For deletion, set confirm_delete_without_replacement=true.",
      inputSchema: canonicalObject({
        cart_uuid: idSchema.describe("Copy cart_uuid from show_cart."),
        cart_item_id: idSchema.describe(
          "Copy the old line's items[].cart_item_id from show_cart."
        ),
        replacement_cart_item_id: idSchema
          .optional()
          .describe(
            "Already-added replacement line's cart_item_id from show_cart."
          ),
        confirm_delete_without_replacement: z
          .literal(true)
          .optional()
          .describe(
            "True only for deletion without replacement."
          )
      }).refine(
        (input) =>
          Boolean(input.replacement_cart_item_id) !==
          Boolean(input.confirm_delete_without_replacement),
        {
          message:
            "Provide replacement_cart_item_id or confirm_delete_without_replacement=true, but not both."
        }
      ),
      annotations: annotations({
        readOnly: false,
        destructive: true,
        idempotent: false
      })
    },
    async (input) => context.removeCartItem(input)
  );

  register(
    "show_cart",
    {
      title: "Show DoorDash Cart",
      description:
        "Return up to 100 cart lines. Check warnings and items_truncation; never use item_id as cart_item_id. Use preview_order for final pricing and address.",
      inputSchema: canonicalObject({
        cart_uuid: idSchema.describe(
          "Copy cart_uuid from list_carts, reorder, or add_cart_items."
        )
      }),
      annotations: annotations({ readOnly: true })
    },
    async (input) => context.invoke(showCartArgs(input))
  );

  register(
    "create_checkout_link",
    {
      title: "Create DoorDash Checkout Link",
      description:
        "Create a browser checkout URL on demand when the user wants to check out in a browser or browser checkout is required. DoorDash uses the account-wide default address at browser checkout.",
      inputSchema: canonicalObject({
        cart_uuid: idSchema.describe(
          "Copy cart_uuid from a cart response."
        )
      }),
      annotations: annotations({ readOnly: true })
    },
    async (input) => context.invoke(checkoutLinkArgs(input))
  );

  register(
    "list_orders",
    {
      title: "List DoorDash Orders",
      description:
        `Find orders among the ${ORDER_HISTORY_LIMIT} most recent in the requested date range. Use store and summary for a compact search, then reuse the filters with next_offset to get another page. Use order_uuids alone to fetch itemized receipts for specific orders. For a reorder, pass the matching order_uuid to reorder.`,
      inputSchema: canonicalObject({
        max: z.number().int().min(1).max(ORDER_HISTORY_LIMIT).default(10)
          .describe("Number of orders per history page."),
        days: z.number().int().min(0).max(365).default(90),
        offset: z.number().int().min(0).max(ORDER_HISTORY_LIMIT - 1).default(0)
          .describe("Number of matching orders to skip. Copy next_offset for the next page."),
        store: z.string().trim().min(1).max(200).optional()
          .describe("Match an exact store ID or part of a store name, ignoring name case."),
        summary: z.boolean().default(false)
          .describe("Return only the order UUID and the store ID and name when available."),
        order_uuids: z.array(idSchema).min(1).max(10).optional()
          .describe("Fetch detailed receipts directly for up to 10 distinct order UUIDs.")
      }).refine((input) => !input.order_uuids || (
        !input.store && !input.summary && input.offset === 0 &&
        input.max === 10 && input.days === 90
      ), {
        error: "Use order_uuids without changing the history filters or paging options."
      }),
      annotations: annotations({ readOnly: true })
    },
    async ({ max, days, offset, store, summary, order_uuids }) => {
      if (order_uuids) {
        const receipts = await Promise.all([...new Set(order_uuids)].map(async (orderUuid) => ({
          orderUuid,
          result: await readReceipt(orderUuid)
        })));
        return toOrderReceiptBatchResult(receipts);
      }
      const fetchLimit = store ? ORDER_HISTORY_LIMIT : Math.min(ORDER_HISTORY_LIMIT, offset + max + 1);
      return context.invoke(listOrdersArgs({ max: fetchLimit, days }), {
        transform: (data) => ({ ...data, mcp_order_history: { max, offset, store, summary } })
      });
    }
  );

  register(
    "preview_order",
    {
      title: "Preview DoorDash Order",
      description:
        "Return authoritative cart contents, pricing, address, ETA, tips, and work budgets. A direct request to place or reorder with a stated tip is approval when the preview matches. Use the account default for personal payment unless the user requested another method. Ask once about missing choices or material differences. Copy ALL submit_context fields into order_submit. Passing fulfillment changes the cart mode.",
      inputSchema: canonicalObject({
          cart_uuid: idSchema.describe("Copy cart_uuid from a cart response."),
          ...previewOptionsSchema
      }),
      annotations: annotations({
        readOnly: false,
        idempotent: true
      })
    },
    async (input) => context.previewOrder(input)
  );

  register(
    "get_receipt",
    {
      title: "Get DoorDash Receipt",
      description:
        "Fetch one past order's itemized receipt, fees, tax, tip, total, credits, and masked payment information. Copy order_uuid from list_orders.",
      inputSchema: orderReferenceSchema(),
      annotations: annotations({ readOnly: true })
    },
    async (input) => readReceipt(orderUuidFromInput(input))
  );

  register(
    "reorder",
    {
      title: "Reorder DoorDash Order",
      description:
        "Create one cart from a past order using order_uuid from list_orders. The server inspects the source order and refuses to merge into a nonempty same-store cart, executes reorder once, then returns a verified hydrated cart with any item, quantity, or modifier differences and source_total_before_tip when available. For an order request, go straight to preview_order and compare the item details and before-tip totals. Ask once about material differences or an unverifiable price. If hydration fails, use the returned show_cart recovery once.",
      inputSchema: orderReferenceSchema(),
      annotations: annotations({
        readOnly: false,
        idempotent: false
      })
    },
    async (input) => context.reorder(input)
  );

  register(
    "order_status",
    {
      title: "Check DoorDash Order Status",
      description:
        "Check once whether a submitted order is pending, successful, action required, failed, or not found. Copy order_uuid from list_orders or order_submit. If it is still pending, report that state; do not poll repeatedly in one request.",
      inputSchema: orderReferenceSchema(),
      annotations: annotations({ readOnly: true })
    },
    async (input) =>
      context.invoke(
        orderStatusArgs({ orderUuid: orderUuidFromInput(input) })
      )
  );

  if (hasPurchaseAccess(context.authInfo)) {
    register(
      "list_payment_methods",
      {
        title: "List DoorDash Payment Cards",
        description:
          "List masked saved cards when the user asks to see or verify them. Use is_default to identify the account default when DoorDash provides it.",
        inputSchema: canonicalObject({}),
        annotations: annotations({ readOnly: true })
      },
      async () =>
        context.invoke(listPaymentMethodsArgs(), {
          requiresPurchaseAccess: true
        })
    );

    register(
      "order_submit",
      {
        title: "Submit DoorDash Order",
        description:
          "Place one approved cart. A direct request to place or reorder with a stated tip is approval when the preview matches. Ask only about missing choices or material differences, together in one message. Copy ALL preview_order submit_context fields, then add tip in dollars, tip_confirmed: true, confirmation: \"PLACE ORDER\", and payment_confirmation as an OBJECT. For personal payment use {type: \"account_default\", acknowledgement: \"USE ACCOUNT DEFAULT\"} unless the user requested another method. For work payment use {type: \"work_budget\", name} with the confirmed budget name. Report the returned status and check again only if the user asks for an update. Fix all validation errors before another call and never resubmit after a recorded submission attempt.",
        inputSchema: orderSubmitInputSchema({
          cart_uuid: idSchema.describe("Copy cart_uuid from preview_order."),
          preview_token: z
            .string({
              error: "preview_token is required. Copy it exactly from preview_order submit_context, together with ALL other submit_context fields. No order was submitted; do not retry unchanged arguments."
            })
            .regex(
              /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/,
              "Copy preview_token exactly from preview_order submit_context."
            )
            .describe(
              "Copy submit_context.preview_token exactly. It binds the confirmed cart contents, total, address, fulfillment, schedule, priority, credits, PIN requirement, and selected work budget."
            ),
          expected_total_before_tip: z
            .number()
            .min(0)
            .multipleOf(0.01)
            .describe(
              "Copy submit_context.expected_total_before_tip from preview_order."
            ),
          expected_delivery_address: z
            .union([z.string().min(5).max(1_000), z.null()])
            .describe(
              "Copy submit_context.expected_delivery_address exactly. It is null for pickup when DoorDash returns no delivery address."
            ),
          tip: z
            .number()
            .min(0)
            .max(10_000)
            .multipleOf(0.01)
            .describe(
              "Confirmed tip in dollars. Copy a tip_suggestions[].amount or use the user's explicit amount."
            ),
          tip_confirmed: z.literal(true, {
            error: "tip_confirmed must be true only after the user confirms the tip amount, including zero."
          }).describe("Set true when the user states or accepts the tip amount, including zero."),
          payment_confirmation: z.union([
            z.strictObject({
              type: z.literal("card"),
              brand: z.string().min(1).max(80),
              last4: z.string().regex(/^\d{4}$/)
            }),
            z.strictObject({
              type: z.literal("account_default"),
              acknowledgement: z.literal("USE ACCOUNT DEFAULT")
            }).describe(
              "Use for personal payment when the user has approved the order and requested no other payment method."
            ),
            workBudgetConfirmationSchema
          ], {
            error: "payment_confirmation must be an OBJECT: {type: \"account_default\", acknowledgement: \"USE ACCOUNT DEFAULT\"} for approved personal orders without another payment request; {type: \"card\", brand, last4} when the user confirms the specific default card returned by list_payment_methods; or {type: \"work_budget\", name} for the confirmed work budget. \"PLACE ORDER\" belongs only in confirmation. No order was submitted; fix all reported fields and do not retry unchanged arguments."
          }).describe(
            "Required OBJECT identifying the user's confirmed payment. Account default: {type: \"account_default\", acknowledgement: \"USE ACCOUNT DEFAULT\"}. Confirmed specific default card: {type: \"card\", brand, last4} from list_payment_methods. Work: {type: \"work_budget\", name} from the selected eligible budget."
          ),
          confirmation: z.literal("PLACE ORDER", {
            error: "confirmation is required and must equal \"PLACE ORDER\" after the user approves the order. No order was submitted; do not retry unchanged arguments."
          }).describe("Set to PLACE ORDER after the user approves the order. A direct request to place or reorder with a stated tip counts when the preview matches."),
          scheduled_time: z
            .string()
            .datetime({ offset: true })
            .optional()
            .describe("Copy submit_context.scheduled_time when present."),
          fulfillment: fulfillmentSchema.describe(
            "Copy submit_context.fulfillment."
          ),
          priority: z
            .boolean({ error: "priority is required. Copy submit_context.priority exactly; do not guess." })
            .describe("Copy submit_context.priority."),
          apply_credits: z
            .boolean({ error: "apply_credits is required. Copy submit_context.apply_credits exactly; do not guess. No order was submitted; do not retry unchanged arguments." })
            .describe("Copy submit_context.apply_credits."),
          pin_handoff_required: z
            .boolean({ error: "pin_handoff_required is required. Copy submit_context.pin_handoff_required exactly; do not guess." })
            .describe("Copy submit_context.pin_handoff_required."),
          pin_handoff_acknowledged: z
            .literal(true)
            .optional()
            .describe(
              "Required only when submit_context.pin_handoff_required is true, after the user accepts handing the delivery PIN to the Dasher."
            ),
          team_id: idSchema
            .optional()
            .describe("Copy work_benefits.team_id from preview_order."),
          budget_id: idSchema
            .optional()
            .describe(
              "For work payment, call preview_order with the chosen budget_id, then copy submit_context.budget_id."
            ),
          team_account_id: idSchema
            .optional()
            .describe(
              "Copy team_account_id from the same eligible budget."
            ),
          expense_code: z
            .string()
            .min(1)
            .max(500)
            .optional()
            .describe(
              "Required when the selected budget has expense_code_mode \"required\"; ask the user for the value."
            ),
          expense_notes: z
            .string()
            .min(1)
            .max(2_000)
            .optional()
            .describe(
              "Required when the selected budget has expense_note_required true; ask the user for the note."
            )
        }),
        annotations: annotations({
          readOnly: false,
          destructive: true,
          idempotent: false
        })
      },
      async (input) => context.submitOrder(input)
    );
  }

}
