// A suite in a child process whose environment carries fake cloud credentials. Its setup must clear them before the
// app opens, so the model list is the scripted provider's four and nothing from the ambient keys. It prints the list
// for the test that starts it.
import { cleanUp, openApp, owner, scriptedModel } from "../helpers.ts";

const app = await openApp(scriptedModel());

try {
    const models = (await app.hello(owner(app))).models;

    console.log(JSON.stringify(models.map((model) => `${model.provider}/${model.id}`).sort()));
} finally {
    await app.close();
    cleanUp();
}
