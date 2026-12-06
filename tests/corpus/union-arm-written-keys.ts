// An object literal headed for a union of records with no discriminant
// takes the arm whose fields are exactly the keys it writes. The list below
// types its elements `{ pinned } | { updatedAt }`, and its checker context
// is the one record with every key optional, which fits both arms by width.
// A method reached through an interface whose options hold a field with no
// layout of its own (`Date | Record<string, unknown>`) builds its argument
// from the literal's own type, which is where the arms come from.
type Order = { title?: "asc" | "desc"; pinned?: "asc" | "desc"; updatedAt?: "asc" | "desc" };
interface Notes {
  list(options: { since?: Date | Record<string, unknown>; orderBy?: Order | readonly Order[] }): string;
}

const notes: Notes = {
  list: (options) => JSON.stringify(options.orderBy),
};
console.log(notes.list({ orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }] }));
console.log(notes.list({ orderBy: [{ title: "asc" }, { pinned: "desc" }, { title: "desc" }] }));
console.log(notes.list({ orderBy: { updatedAt: "asc" } }));

function make(): Notes {
  return { list: (options) => Object.keys(options.orderBy ?? {}).join(",") };
}
console.log(make().list({ orderBy: [{ pinned: "asc" }, { updatedAt: "desc" }] }));

class Shelf implements Notes {
  list(options: { orderBy?: unknown }): string {
    return Array.isArray(options.orderBy) ? options.orderBy.map((o) => Object.keys(o)[0]).join(" then ") : "one";
  }
}
const shelf: Notes = new Shelf();
console.log(shelf.list({ orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }, { title: "asc" }] }));
