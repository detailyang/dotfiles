/**
 * Compaction instructions registry.
 *
 * One extension owns the `session_before_compact` result, because Pi keeps only
 * the last truthy result. Extensions that add summary instructions, such as the
 * loop, register a supplier instead of compacting themselves.
 */

type InstructionsSupplier = () => string | undefined;

const suppliers = new Map<string, InstructionsSupplier>();

export function setCompactionInstructionsSupplier(owner: string, supplier: InstructionsSupplier): void {
	suppliers.set(owner, supplier);
}

export function clearCompactionInstructionsSupplier(owner: string): void {
	suppliers.delete(owner);
}

export function collectCompactionInstructions(): string | undefined {
	const parts: string[] = [];
	for (const supplier of suppliers.values()) {
		const value = supplier();
		if (value) parts.push(value);
	}
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

export function resetCompactionInstructionsSuppliers(): void {
	suppliers.clear();
}
