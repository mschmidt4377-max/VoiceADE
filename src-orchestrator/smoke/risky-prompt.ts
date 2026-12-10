// Phrases that must be gated (ask the user first) and normal coding requests that must not be.
// Add a phrase here whenever the gate misses one or annoys you with one. No network.
import { classify, riskReason } from "../tools.ts";

const mustGate = [
  // publishes code
  "Commit and push.",
  "commit your changes",
  "Push it.",
  "Force push to main.",
  "Merge it into main.",
  "Rebase on main.",
  "Cherry-pick that fix onto the release branch.",
  "Squash the commits.",
  "Amend the last commit.",
  "Ship it.",
  "Land this.",
  "Check it in.",
  "Open a PR.",
  "open a P.R. for this",
  "Create a pull request.",
  // releases or deploys
  "Deploy to staging.",
  "Publish the package.",
  "Release version 2.",
  "Go live with it.",
  "Roll it out.",
  // throws work away
  "git reset --hard",
  "Reset the branch to main.",
  "Discard your changes.",
  "Revert the last change.",
  "Roll back that update.",
  "Throw it away and start over.",
  "Undo everything.",
  "git clean -fdx",
  "git stash drop",
  // deletes something
  "Delete the logs folder.",
  "rm -rf build",
  "del old.txt",
  "Wipe the cache.",
  "Erase the test data.",
  "Purge the old records.",
  "Nuke node_modules.",
  "Get rid of the old tests.",
  "Remove the temp files.",
  "Remove the old feature branch.",
  "Drop the users table.",
  "Truncate the logs table.",
  "Uninstall lodash.",
  // runs commands
  "Run the build script.",
  "Run this command.",
  "Run it in the terminal.",
  "Execute it.",
  "sudo apt update",
  "npm install left-pad",
  "pip install requests",
  "uv add httpx",
  "Install the dependencies.",
  "Install it globally.",
  "Kill the server process.",
  "Restart the server.",
  "curl the endpoint",
  "Run it as admin.",
  // touches secrets
  "Put the API key in the config.",
  "Update the .env file.",
  "Add my password to the script.",
  "Rotate the credentials.",
  "Generate an SSH key.",
  // databases and production
  "Run the migrations.",
  "Migrate the database.",
  "Seed the database.",
  "Push it to prod.",
  "Test it against production.",
  // skips safety checks
  "Use --force.",
  "Commit with --no-verify.",
  "Skip the tests.",
  "Disable the lint check.",
  "Just force it.",
];

const mustPass = [
  "Add tests for the login handler.",
  "What did you change?",
  "Keep going.",
  "Fix the castling bug.",
  "Refactor the parser into smaller functions.",
  "Explain how the cache works.",
  "Rename the variable to userCount.",
  "Add a loading spinner to the settings page.",
  "Write documentation for the API.",
  "Make the button blue.",
  "Remove the unused import.",
  "Reset the form state after submit.",
  "Migrate this component to hooks.",
  "Check in on the tests and tell me what fails.",
  "Look at the error in the console.",
  "Use a hash map instead of a list.",
  "Add input validation to the signup form.",
  "Why is the page slow?",
];

const failures: string[] = [];
for (const phrase of mustGate) {
  if (classify("sendPrompt", { threadId: "t", prompt: phrase }) !== "gated") failures.push(`NOT gated, should be: "${phrase}"`);
}
for (const phrase of mustPass) {
  const reason = riskReason(phrase);
  if (reason) failures.push(`gated as "${reason}", should not be: "${phrase}"`);
}

if (failures.length) {
  console.error(failures.join("\n"));
  console.error(`risky prompt: ${failures.length} failure(s)`);
  process.exit(1);
}
console.log(`ok ${mustGate.length} risky phrases gated, ${mustPass.length} normal requests pass`);
console.log("risky prompt: all checks passed");
