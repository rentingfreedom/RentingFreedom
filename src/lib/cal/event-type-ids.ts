/**
 * Event type ids across the move from hosted Cal.com to self-hosted Cal.diy
 * (booking.rentingfreedom.com). CALDIY_HOSTED_ID_JOIN_MARKER.
 *
 * During the overlap both systems take bookings, and each Cal Bookings row
 * carries the id of the system it was made on. At the Sheets switch,
 * `Properties.cal_event_type_id` becomes the Cal.diy id and the old hosted id
 * moves to `cal_event_type_id_hosted`. Every event-type -> property join must
 * index BOTH, or bookings on one of the systems stop resolving to their
 * property. n8n's three joins do the same (n8n-caldiy-hosted-id-join-and-manage-link.mjs).
 *
 * Hosted Cal.com ids are 7 digits; Cal.diy ids are small sequential integers.
 */

export function isHostedEventTypeId(id: string | number | null | undefined): boolean {
  return /^\d{7,}$/.test(String(id ?? "").trim());
}

/** Every event type id a property answers to: the current one, then the hosted one if kept. */
export function propertyEventTypeIds(p: {
  cal_event_type_id?: string | null;
  cal_event_type_id_hosted?: string | null;
}): string[] {
  return [p.cal_event_type_id, p.cal_event_type_id_hosted]
    .map((v) => String(v ?? "").trim())
    .filter((v, i, all) => v !== "" && all.indexOf(v) === i);
}
