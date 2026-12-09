/**
 * Yard-sign leads — YARD_SIGN_MARKER (docs/scope-yard-sign-leads.md).
 *
 * Amanda creates the person by hand in FUB with source "Yard Sign" and leaves
 * them in FUB's default stage (`Lead`). They appear on `/outreach` as
 * "awaiting property"; "Add initial inquiry" writes the Inquiries row and moves
 * them into the tenant inquiry stage, which is what starts ID verification.
 *
 * Plain constants only, so both server and client code can import this.
 */

/** FUB `source` value. Matched case-insensitively (FUB's own filter is). */
export const YARD_SIGN_FUB_SOURCE = "Yard Sign";

/** `Inquiries.source` written for these rows — what the funnel's bySource groups on. */
export const YARD_SIGN_INQUIRY_SOURCE = "yard_sign";

/**
 * Where "Add initial inquiry" moves the person. Must be in the live
 * `allowed_stages` Settings value or nothing downstream will send — the
 * action re-checks that at run time and refuses rather than moving someone
 * into a stage that would silently strand them. This module does NOT own the
 * stage lists; if this name changes in FUB, change it here.
 */
export const YARD_SIGN_TARGET_STAGE = "Tenant Inquiry Lead (Do Not Contact)";

/**
 * The only stage the action will move FROM. FUB puts hand-created people in
 * `Lead` (verified 2026-12-08: 3215, 3240, 3245). Anything else — an owner
 * stage, a cold or trash stage — is someone else's decision, so the action
 * refuses rather than guess. A person ALREADY in an allowed (tenant) stage is
 * fine and is not moved.
 */
export const YARD_SIGN_FROM_STAGE = "Lead";
