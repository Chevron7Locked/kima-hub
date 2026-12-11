"use client";

import { useMemo, useState } from "react";
import { Check, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { cn } from "@/lib/cn";
import { notify } from "@/lib/notify";
import { queueSource } from "@/lib/queue-source";
import { RuleBuilder } from "./RuleBuilder";
import { SmartPlaylistPreview } from "./SmartPlaylistPreview";
import { isTreeValid, serializeRules, starterTree } from "../rules";
import {
    MAX_LIMIT,
    MIN_LIMIT,
    SORT_FIELDS,
    sortFieldLabel,
    type RuleGroup,
    type SmartPlaylist,
    type SmartPlaylistInput,
    type SmartPlaylistSortDir,
    type SmartPlaylistSortField,
} from "../types";
import { useCreateSmartPlaylist, useUpdateSmartPlaylist, type SmartPlaylistDraft } from "../hooks";
import { useUnsavedChanges } from "../useUnsavedChanges";

const INPUT =
    "w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white placeholder:text-[var(--text-muted)] outline-none focus:border-brand/50 focus:ring-1 focus:ring-brand/30";

const LABEL = "mb-1.5 block text-xs text-[var(--text-muted)]";

interface FormState {
    name: string;
    description: string;
    root: RuleGroup;
    sortField: SmartPlaylistSortField;
    sortDir: SmartPlaylistSortDir;
    limit: number | null;
}

function formOf(playlist: SmartPlaylist | null | undefined): FormState {
    return playlist
        ? {
              name: playlist.name,
              description: playlist.description ?? "",
              root: playlist.rules.root,
              // A stored null sorts by title, so the form shows the order it really takes.
              sortField: playlist.sortField ?? "title",
              sortDir: playlist.sortDir ?? "desc",
              limit: playlist.limit,
          }
        : {
              name: "",
              description: "",
              root: starterTree().root,
              sortField: "dateAdded",
              sortDir: "desc",
              limit: 100,
          };
}

/** Null means no limit, every matching song; a number must be a whole number of at least 1 and storable. */
function limitOk(limit: number | null): boolean {
    return limit === null || (Number.isInteger(limit) && limit >= MIN_LIMIT && limit <= MAX_LIMIT);
}

interface SmartPlaylistFormProps {
    /** The playlist being edited; nothing (or null) starts a new one. */
    initial?: SmartPlaylist | null;
    onSaved: (playlist: SmartPlaylist) => void;
    /** Where cancel goes when there is nothing unsaved to ask about. */
    onCancel: () => void;
}

/**
 * Creating and editing a smart playlist: name, optional description, the rule tree, sort and limit, with the live
 * result of the rules beside it. Saving is explicit; leaving with edits that are not saved asks first.
 */
export function SmartPlaylistForm({ initial, onSaved, onCancel }: SmartPlaylistFormProps) {
    const [form, setForm] = useState<FormState>(() => formOf(initial));
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const create = useCreateSmartPlaylist();
    const update = useUpdateSmartPlaylist();

    const clean = useMemo(() => JSON.stringify(formOf(initial)), [initial]);
    const dirty = JSON.stringify(form) !== clean;
    const guard = useUnsavedChanges(dirty);

    const rulesReady = isTreeValid(form.root);
    // Memoized: the preview reads this by content, but a fresh object every render would restart its debounce.
    const draft: SmartPlaylistDraft | null = useMemo(
        () =>
            rulesReady
                ? {
                      rules: serializeRules(form.root),
                      sortField: form.sortField,
                      sortDir: form.sortDir,
                      limit: form.limit,
                  }
                : null,
        [rulesReady, form],
    );
    const canSave = form.name.trim().length > 0 && rulesReady && limitOk(form.limit) && !saving;

    const handleSave = async () => {
        const name = form.name.trim();
        if (!name) {
            setError("name is required");
            return;
        }
        if (!rulesReady) {
            setError("finish every rule first");
            return;
        }
        if (!limitOk(form.limit)) {
            setError(`limit must be a whole number from ${MIN_LIMIT} to ${MAX_LIMIT}, or empty for no limit`);
            return;
        }
        setSaving(true);
        setError(null);
        const input: SmartPlaylistInput = {
            name,
            description: form.description.trim() || null,
            rules: serializeRules(form.root),
            sortField: form.sortField,
            sortDir: form.sortDir,
            limit: form.limit,
        };
        try {
            const saved = initial
                ? await update.mutateAsync({ id: initial.id, data: input })
                : await create.mutateAsync(input);
            guard.leave(() => onSaved(saved));
        } catch (err) {
            console.error("Failed to save smart playlist:", err);
            setError(err instanceof Error ? err.message : "couldn't save the smart playlist");
            notify.error("couldn't save the smart playlist");
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <div className="space-y-6">
                <div>
                    <label className={LABEL} htmlFor="smart-playlist-name">
                        name
                    </label>
                    <input
                        id="smart-playlist-name"
                        type="text"
                        value={form.name}
                        onChange={(e) => setForm({ ...form, name: e.target.value })}
                        placeholder="smart playlist name"
                        className={INPUT}
                    />
                </div>

                <div>
                    <label className={LABEL} htmlFor="smart-playlist-description">
                        description (optional)
                    </label>
                    <textarea
                        id="smart-playlist-description"
                        value={form.description}
                        onChange={(e) => setForm({ ...form, description: e.target.value })}
                        rows={2}
                        placeholder="what this playlist is for"
                        className={cn(INPUT, "resize-y")}
                    />
                </div>

                <section aria-label="rules" className="space-y-3">
                    <h2 className="text-sm font-bold tracking-tight text-white">rules</h2>
                    <p className="text-xs text-[var(--text-muted)]">
                        album artist matches the album&apos;s artist, the same record as artist
                    </p>
                    <RuleBuilder
                        group={form.root}
                        onChange={(root) => setForm({ ...form, root })}
                    />
                </section>

                <section aria-label="order and limit" className="space-y-3">
                    <h2 className="text-sm font-bold tracking-tight text-white">order and limit</h2>
                    <div className="flex flex-wrap items-end gap-3">
                        <div>
                            <label className={LABEL} htmlFor="smart-playlist-sort">
                                sort by
                            </label>
                            <select
                                id="smart-playlist-sort"
                                value={form.sortField}
                                onChange={(e) => setForm({ ...form, sortField: e.target.value as SmartPlaylistSortField })}
                                className={cn(INPUT, "h-9 w-auto")}
                            >
                                {SORT_FIELDS.map((key) => (
                                    <option key={key} value={key}>
                                        {sortFieldLabel(key)}
                                    </option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label className={LABEL} htmlFor="smart-playlist-sortdir">
                                order
                            </label>
                            <select
                                id="smart-playlist-sortdir"
                                value={form.sortDir}
                                onChange={(e) =>
                                    setForm({ ...form, sortDir: e.target.value as SmartPlaylistSortDir })
                                }
                                className={cn(INPUT, "h-9 w-auto")}
                            >
                                <option value="asc">ascending</option>
                                <option value="desc">descending</option>
                            </select>
                        </div>
                        <div>
                            <label className={LABEL} htmlFor="smart-playlist-limit">
                                limit (songs)
                            </label>
                            <input
                                id="smart-playlist-limit"
                                type="number"
                                min={MIN_LIMIT}
                                value={form.limit ?? ""}
                                onChange={(e) =>
                                    setForm({ ...form, limit: Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : null })
                                }
                                placeholder="no limit"
                                className={cn(INPUT, "h-9 w-28")}
                            />
                        </div>
                    </div>
                </section>

                <div className="flex flex-wrap items-center gap-3">
                    <Button
                        variant="primary"
                        size="sm"
                        onClick={handleSave}
                        disabled={!canSave}
                        isLoading={saving}
                        aria-label={initial ? "save smart playlist" : "create smart playlist"}
                    >
                        {!saving && <Check className="h-3.5 w-3.5" />}
                        {initial ? "save" : "create"}
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => guard.confirmLeave(onCancel)}
                        aria-label="cancel editing"
                    >
                        <X className="h-3.5 w-3.5" />
                        cancel
                    </Button>
                    {dirty && (
                        <span className="text-xs text-[var(--text-secondary)]">unsaved changes</span>
                    )}
                    {error && <p className="text-xs text-danger-light">{error}</p>}
                </div>
            </div>

            <div className="min-w-0">
                <SmartPlaylistPreview
                    draft={draft}
                    source={queueSource.smart(initial?.id ?? "preview")}
                />
            </div>

            <ConfirmDialog
                isOpen={guard.question.isOpen}
                onClose={guard.question.keepEditing}
                onConfirm={guard.question.discard}
                title="discard unsaved changes?"
                message="this smart playlist has edits that are not saved. leave without saving them?"
                confirmText="discard"
                cancelText="keep editing"
                variant="warning"
            />
        </div>
    );
}
