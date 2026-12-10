// Lets node import src/lib/face.ts, which imports the face data with vite's "?url" suffix.
export async function resolve(specifier, context, next) {
  if (specifier.endsWith("?url")) return { url: "data:text/javascript,export default 'face-cells.bin'", shortCircuit: true };
  return next(specifier, context);
}
