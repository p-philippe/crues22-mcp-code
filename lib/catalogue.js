// Catalogue public des stations : la configuration servie par le connecteur,
// pour que les sites (vigilance-des-crues, Crues 22) la reprennent au lieu
// d'en tenir une copie. Format versionné par `schema`.

import { REGLE_SEUILS, getConfig } from './config.js';
import { VERSION } from './version.js';
import referentiels from '../data/referentiels.json' with { type: 'json' };

export const SCHEMA = 'crues22-catalogue/1';

export async function catalogue() {
  const c = await getConfig();
  const stations = Object.values(c.stations).map((s) => ({
    code: s.code, nom: s.nom, cours_eau: s.cours_eau, bassin: s.bassin, principale: s.principale,
    troncon: s.troncon, troncon_libelle: s.troncon_libelle,
    lat: s.lat, lon: s.lon, commune_insee: s.commune_insee, commune: s.commune_nom,
    seuils_m: s.seuils_m, seuils: s.seuils,
    crues_reference: s.crues_historiques,
    crue_record: s.crues_historiques[0] || null,
    maximum_mesure: s.maximum_mesure,
  }));
  return {
    schema: SCHEMA,
    genere_par: `crues22-mcp ${VERSION}`,
    releve_le: c.releve_le,
    ...(c.referentiels_anciens ? { referentiels_anciens: true } : {}),
    regle_seuils: REGLE_SEUILS,
    sources: referentiels.sources,
    stations,
  };
}
