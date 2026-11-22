// Typed entities over the engine's archetype schema (archetypes.generated.ts, from tools/archetypes.py).
import { ARCHETYPES } from './archetypes.generated.js'

export { SENSORS, TRACKS } from './archetypes.generated.js'

type Schema = typeof ARCHETYPES
export type ArchetypeName = keyof Schema
type FieldSpec = { readonly type: 'number' | 'bool' | 'ref'; readonly default?: number }

type ValueOf<F> = F extends { type: 'ref' } ? AnyEntity | null : F extends { type: 'bool' } ? boolean : number
type FieldsOf<A extends ArchetypeName> = { -readonly [K in keyof Schema[A]]: ValueOf<Schema[A][K]> }
/** A field the engine gives no default must be set when the entity is made; references may be set later. */
type RequiredKeys<A extends ArchetypeName> = {
    [K in keyof Schema[A]]: Schema[A][K] extends { default: number } | { type: 'ref' } ? never : K
}[keyof Schema[A]]
type InitOf<A extends ArchetypeName> = Pick<FieldsOf<A>, RequiredKeys<A>> & Partial<FieldsOf<A>>

/** Distributes over a union of names, so archetypes that share a layout share one init and field type. */
export type Fields<A extends ArchetypeName> = A extends ArchetypeName ? FieldsOf<A> : never
export type Init<A extends ArchetypeName> = A extends ArchetypeName ? InitOf<A> : never

export class Entity<A extends ArchetypeName = ArchetypeName> {
    constructor(
        readonly archetype: A,
        readonly fields: Fields<A>,
    ) {}
}

/** One entity type per archetype, so a union of names gives a union of entities that narrows on `archetype`. */
export type EntityOf<A extends ArchetypeName> = A extends ArchetypeName ? Entity<A> : never
export type AnyEntity = EntityOf<ArchetypeName>

const specs = (archetype: ArchetypeName) => ARCHETYPES[archetype] as Record<string, FieldSpec>

/** Every field in the engine's order, as level data lists them: the given value, else the engine's default, else 0 or no reference. */
export const makeEntity = <A extends ArchetypeName>(archetype: A, init: Init<A>): EntityOf<A> => {
    const given = init as Record<string, unknown>
    for (const name of Object.keys(given)) {
        if (!(name in specs(archetype))) throw new Error(`${archetype} has no field '${name}' (rerun tools/archetypes.py?)`)
    }
    const fields: Record<string, unknown> = {}
    for (const [name, spec] of Object.entries(specs(archetype))) {
        fields[name] = given[name] ?? spec.default ?? (spec.type === 'ref' ? null : 0)
    }
    return new Entity(archetype, fields as Fields<A>) as EntityOf<A>
}

export const isArchetype = (name: string): name is ArchetypeName => name in ARCHETYPES

/** Checks a name built from parts (`ExBreakTapNote`) against the engine and narrows it to the expected family. */
export const archetypeNamed = <A extends ArchetypeName>(name: string, family: (name: ArchetypeName) => name is A): A => {
    if (!isArchetype(name) || !family(name)) throw new Error(`the engine has no archetype ${name} (rerun tools/archetypes.py?)`)
    return name
}

// Families: archetypes of one layout, told apart by name.
export type TapName = Extract<ArchetypeName, `${string}TapNote` | `${string}StarNote`>
export type HoldName = Exclude<Extract<ArchetypeName, `${string}HoldNote`>, `${string}TouchHoldNote`>
export type TouchName = Extract<ArchetypeName, `${string}TouchNote`>
export type TouchHoldName = Extract<ArchetypeName, `${string}TouchHoldNote`>
export type SlideName = Exclude<Extract<ArchetypeName, `${string}SlideNote`>, `Conn${string}`>

export const isTap = (n: ArchetypeName): n is TapName => /(Tap|Star)Note$/.test(n)
export const isHold = (n: ArchetypeName): n is HoldName => n.endsWith('HoldNote') && !n.endsWith('TouchHoldNote')
export const isTouch = (n: ArchetypeName): n is TouchName => n.endsWith('TouchNote')
export const isTouchHold = (n: ArchetypeName): n is TouchHoldName => n.endsWith('TouchHoldNote')
export const isSlide = (n: ArchetypeName): n is SlideName => n.endsWith('SlideNote') && !n.startsWith('Conn')
