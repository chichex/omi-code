// Operaciones puras sobre el borrador de la tabla de perfiles. Ninguna muta el catálogo que recibe ni hace I/O:
// la tabla las encadena y sólo al guardar se valida con parseProfileCatalog y se escribe.
import { isProfileName, type ModelProfile, type ProfileCatalog, type ProfileCell } from "./model-profiles.ts";

export const MAX_PROFILES = 64;

/** Por qué ese nombre no sirve; undefined: sirve. `except` es el perfil que se está renombrando. */
export function profileNameProblem(catalog: ProfileCatalog, text: string, except?: string): string | undefined {
	const name = text.trim();
	if (!isProfileName(name)) return "Un nombre visible de hasta 80 caracteres";
	return name !== except && catalog.profiles.some((profile) => profile.name === name) ? "Ya hay un perfil con ese nombre" : undefined;
}

const update = (catalog: ProfileCatalog, name: string, change: (profile: ModelProfile) => ModelProfile): ProfileCatalog =>
	({ ...catalog, profiles: catalog.profiles.map((profile) => profile.name === name ? change(profile) : profile) });

/** Asigna una celda o, con `undefined`, la vacía: esa etapa vuelve a heredar del orquestador. */
/** `row`: `orchestrator` o la clave de texto de la fila, como `implementer`. */
export function setCell(catalog: ProfileCatalog, name: string, row: string, cell: ProfileCell | undefined): ProfileCatalog {
	return update(catalog, name, (profile) => {
		if (row === "orchestrator") {
			const { orchestrator: _removed, ...rest } = profile;
			return cell ? { ...rest, orchestrator: cell } : rest;
		}
		const models = { ...profile.models };
		if (cell) models[row] = cell; else delete models[row];
		return { ...profile, models };
	});
}

/** El primer perfil queda como predeterminado: con uno solo, no hay otra cosa que elegir. */
export function addProfile(catalog: ProfileCatalog, text: string): ProfileCatalog {
	const name = text.trim();
	return { ...catalog, defaultProfile: catalog.profiles.length ? catalog.defaultProfile : name, profiles: [...catalog.profiles, { name, models: {} }] };
}

/** El predeterminado sigue al perfil renombrado. */
export function renameProfile(catalog: ProfileCatalog, from: string, text: string): ProfileCatalog {
	const to = text.trim();
	return { ...update(catalog, from, (profile) => ({ ...profile, name: to })), defaultProfile: catalog.defaultProfile === from ? to : catalog.defaultProfile };
}

/** Si era el predeterminado, no queda ninguno: no se elige otro por la persona. */
export function removeProfile(catalog: ProfileCatalog, name: string): ProfileCatalog {
	return { ...catalog, defaultProfile: catalog.defaultProfile === name ? null : catalog.defaultProfile, profiles: catalog.profiles.filter((profile) => profile.name !== name) };
}

export const setDefaultProfile = (catalog: ProfileCatalog, name: string | null): ProfileCatalog => ({ ...catalog, defaultProfile: name });
