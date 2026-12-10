"use client";

import { Signpost } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import type { AwaitingPropertyLead } from "@/lib/metrics/in-flight";

/**
 * YARD_SIGN_MARKER — hand-created yard-sign leads that have no inquiry yet.
 *
 * Kept OUT of the main table on purpose: that table, its filter pills and the
 * pipeline chart are all derived from Inquiries rows, and these people have
 * none — they have no ladder to draw and no position on the chart. Folding them
 * in would break the Active + Suppressed + Abandoned = All partition. Once
 * "Add initial inquiry" writes their row, they leave this list and appear in
 * the table like any other lead.
 */
export function AwaitingPropertyCard({
  leads,
  isAdmin,
  onAddInitialInquiry,
}: {
  leads: AwaitingPropertyLead[];
  isAdmin: boolean;
  onAddInitialInquiry: (lead: AwaitingPropertyLead) => void;
}) {
  if (!leads.length) return null;
  return (
    <Card>
      <CardContent className="space-y-3">
        <div className="flex items-center gap-2 text-sm font-medium text-gray-700 dark:text-gray-300">
          <Signpost className="h-4 w-4" aria-hidden />
          Yard-sign leads waiting for a property
          <span className="font-normal text-gray-500 dark:text-gray-400">· {leads.length}</span>
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Created in Follow Up Boss with source &ldquo;Yard Sign&rdquo; and no inquiry yet. Nothing is sent
          to them until a property is picked.
        </p>
        <div className="divide-y divide-gray-100 dark:divide-gray-800">
          {leads.map((l) => (
            <div key={l.personId} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 text-sm">
              <div className="min-w-[10rem] font-medium">{l.name || `FUB #${l.personId}`}</div>
              <div className="text-gray-600 dark:text-gray-300">{l.phone || <span className="text-red-600 dark:text-red-400">no phone</span>}</div>
              <div className="text-gray-500 dark:text-gray-400">{l.email}</div>
              <div className="text-xs text-gray-500 dark:text-gray-400">
                {l.stage || "no stage"}
                {l.createdAt ? ` · created ${new Date(l.createdAt).toLocaleString()}` : ""}
              </div>
              {isAdmin && (
                <Button size="sm" variant="outline" className="ml-auto" onClick={() => onAddInitialInquiry(l)}>
                  Add initial inquiry
                </Button>
              )}
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
