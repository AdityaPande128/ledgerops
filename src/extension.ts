import * as vscode from 'vscode';

let saveTimeout: NodeJS.Timeout | undefined;
let statusBarItem: vscode.StatusBarItem;

export function activate(context: vscode.ExtensionContext) {
	const ledgerOpsDiagnostics = vscode.languages.createDiagnosticCollection('ledgerOpsDiagnostics');
	context.subscriptions.push(ledgerOpsDiagnostics);

	// Create and register Stataus Bar Item
	statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	statusBarItem.text = `$(pulse) LedgerOps: Ready`;
	statusBarItem.show();
	context.subscriptions.push(statusBarItem);

	// Register command to set Gemini API Key
	const setApiKeyCommand = vscode.commands.registerCommand('ledgerops.setGeminiApiKey', async () => {
		const apiKey = await vscode.window.showInputBox({
			prompt: 'Enter your Google Gemini API Key',
			password: true,
			ignoreFocusOut: true
		});

		if (apiKey) {
			await context.secrets.store('geminiApiKey', apiKey);
			vscode.window.showInformationMessage('LedgerOps: Gemini API Key stored successfully securely.');
		}
	});
	context.subscriptions.push(setApiKeyCommand);

	const disposable = vscode.workspace.onDidSaveTextDocument((document: vscode.TextDocument) => {
		if (document.fileName.endsWith('.tf')) {
			ledgerOpsDiagnostics.delete(document.uri);

			// Setup Debounce
			if (saveTimeout) {
				clearTimeout(saveTimeout);
			}

			saveTimeout = setTimeout(async () => {
				const apiKey = await context.secrets.get('geminiApiKey');
				if (!apiKey) {
					vscode.window.showWarningMessage('LedgerOps: Gemini API Key not set. Please run "LedgerOps: Set Gemini API Key".');
					return;
				}

				// Fetch configured user settings
				const config = vscode.workspace.getConfiguration('ledgerops');
				const configTags: any = config.get('defaultTags') || { Environment: "Dev", Project: "LedgerOps" };
				const budgetLimit: number = config.get('monthlyBudget') || 500;

				// Format configured tags into a Terraform string block
				const tagLines = Object.entries(configTags).map(([k, v]) => `    ${k} = "${v}"`).join('\n');
				const formattedTagsBlock = `  tags = {\n${tagLines}\n  }\n`;

				const text = document.getText();
				statusBarItem.text = `$(sync~spin) LedgerOps: Analyzing...`;

				try {
					const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
						method: 'POST',
						headers: {
							'Content-Type': 'application/json'
						},
						body: JSON.stringify({
							systemInstruction: {
								parts: [
									{
										text: `Analyze this Terraform code. Return a JSON object strictly matching this schema:
{
  "total_cost": number, // total realistic monthly cost of all resources
  "resources": [
    {
      "type": string, // e.g., "aws_instance", "aws_db_instance"
      "name": string, // the terraform identifier name
      "cost": number, // estimated monthly cost for just this resource
      "missing_tags": boolean // whether standard billing tags are missing
    }
  ]
}`
									}
								]
							},
							contents: [
								{
									parts: [
										{
											text: text
										}
									]
								}
							],
							generationConfig: {
								responseMimeType: "application/json"
							}
						})
					});

					if (!response.ok) {
						throw new Error(`Gemini API error: ${response.statusText}`);
					}

					const data: any = await response.json();
					console.log('LedgerOps Gemini API Response:', JSON.stringify(data, null, 2));

					try {
						let resultText = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
						resultText = resultText.replace(/```json/g, '').replace(/```/g, '');
						const resultJson = JSON.parse(resultText);

						const totalCost = resultJson.total_cost || 0;
						const resources = resultJson.resources || [];

						// Update Status Bar
						statusBarItem.text = `$(credit-card) LedgerOps: $${totalCost}/mo`;
						if (totalCost > budgetLimit) {
							statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
						} else {
							statusBarItem.backgroundColor = undefined;
						}

						// Calculate Diagnostics and general warnings
						const diagnostics: vscode.Diagnostic[] = [];
						const lines = text.split(/\r?\n/);
						let requiresAutoTag = false;

						// Iterate over Gemini's resource analysis
						for (const res of resources) {
							if (res.cost > budgetLimit || res.missing_tags) {
								if (res.missing_tags) requiresAutoTag = true;

								// Find line number of this specific resource declaration
								for (let i = 0; i < lines.length; i++) {
									const line = lines[i];
									const targetString = `resource "${res.type}" "${res.name}"`;

									if (line.includes(targetString)) {
										const index = line.indexOf(targetString);
										const range = new vscode.Range(i, index, i, index + targetString.length);

										let message = `LedgerOps Warning: `;
										if (res.cost > budgetLimit) message += `Resource exceeds $${budgetLimit} budget (Est. $${res.cost}/mo). `;
										if (res.missing_tags) message += `Missing required billing tags!`;

										const diagnostic = new vscode.Diagnostic(
											range,
											message,
											vscode.DiagnosticSeverity.Warning
										);
										diagnostics.push(diagnostic);
										break;
									}
								}
							}
						}

						// Apply Diagnostics visually under the code
						if (diagnostics.length > 0) {
							ledgerOpsDiagnostics.set(document.uri, diagnostics);
						}

						// Prompt for Auto-tag if missing tags were flagged
						if (requiresAutoTag) {
							vscode.window.showInformationMessage(
								`LedgerOps: Total Est. Cost: $${totalCost}/mo. Missing billing tags detected.`,
								'Auto-Tag'
							).then(async selection => {
								if (selection === 'Auto-Tag') {
									const editor = vscode.window.activeTextEditor;
									if (editor && editor.document.fileName.endsWith('.tf')) {
										const doc = editor.document;
										const docText = doc.getText();
										const edit = new vscode.WorkspaceEdit();
										const docLines = docText.split(/\r?\n/);

										let currentResourceStart = -1;
										let hasTags = false;
										let braceCount = 0;

										for (let i = 0; i < docLines.length; i++) {
											const line = docLines[i];

											if (line.match(/^resource\s+"aws_[^"]+"\s+"[^"]+"\s+\{/)) {
												currentResourceStart = i;
												hasTags = false;
												braceCount = 1;
												continue;
											}

											if (currentResourceStart !== -1) {
												if (line.trim().startsWith('tags = {') || line.trim().startsWith('tags =')) {
													hasTags = true;
												}

												braceCount += (line.match(/\{/g) || []).length;
												braceCount -= (line.match(/\}/g) || []).length;

												if (braceCount === 0) {
													if (!hasTags) {
														// Dynamically inject custom configured tags
														edit.insert(doc.uri, new vscode.Position(i, 0), formattedTagsBlock);
													}
													currentResourceStart = -1;
												}
											}
										}

										const success = await vscode.workspace.applyEdit(edit);
										if (success) {
											vscode.window.showInformationMessage('LedgerOps: Custom tags auto-injected successfully.');
										} else {
											vscode.window.showErrorMessage('LedgerOps: Failed to apply auto-tags.');
										}
									}
								}
							});
						}

					} catch (e) {
						statusBarItem.text = `$(error) LedgerOps: Display Error`;
						vscode.window.showErrorMessage('LedgerOps: Successfully received response from Gemini, but failed to parse JSON display.');
					}

				} catch (error) {
					statusBarItem.text = `$(error) LedgerOps: API Error`;
					console.error('LedgerOps Error analyzing Terraform cost:', error);
					vscode.window.showErrorMessage('LedgerOps: Failed to analyze Terraform infrastructure costs.');
				}
			}, 2000);
		}
	});

	context.subscriptions.push(disposable);
}

export function deactivate() {
	if (saveTimeout) {
		clearTimeout(saveTimeout);
	}
	if (statusBarItem) {
		statusBarItem.dispose();
	}
}
