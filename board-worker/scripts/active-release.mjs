// Which Git commit does the active Worker run? Read from the deployment list.
// deploy.mjs ends each deployment message with "(<git sha>)". A secret change makes
// Cloudflare deploy a copy of the running Worker with no message, so the commit is the
// one named by the deployment the secret changes came after, as long as the script
// (its etag) is still the same. Any other deployment without a Git SHA, a rollback for
// one, may run other code and stops the check.
const named = (deployment) => /\(([a-f0-9]{7,40})\)$/.exec(deployment.annotations?.["workers/message"] ?? "")?.[1];
const whole = (deployment) => deployment.versions?.length === 1 && deployment.versions[0].percentage === 100;

export function activeRelease(deployments, etagOf) {
  const list = [...deployments].sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  if (!list.length || !whole(list[0])) throw Error("Expected a single active Worker at 100%.");
  const version = list[0].versions[0].version_id;
  let secretChanges = 0;
  for (const deployment of list) {
    if (!whole(deployment)) break;
    const hash = named(deployment);
    if (hash) {
      const source = deployment.versions[0].version_id;
      if (source !== version) {
        const etag = etagOf(version);
        if (!etag || etag !== etagOf(source)) {
          throw Error(`The active Worker does not run the script of the deployment that names ${hash}. Verify the deployed source before continuing.`);
        }
      }
      return { version, hash, secretChanges };
    }
    if (deployment.annotations?.["workers/triggered_by"] !== "secret") break;
    secretChanges++;
  }
  throw Error(`No Git SHA in the active deployment message${secretChanges ? " or in the deployment its secret changes came after" : ""}. Verify the deployed source before continuing.`);
}
