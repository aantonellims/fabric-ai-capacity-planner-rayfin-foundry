// Microsoft Foundry account + project + model deployment + role assignment for the advisor agent.
param environmentName string
param location string
param modelName string
param modelVersion string
param modelSkuName string
param modelCapacity int
param deployerPrincipalId string
param deployerPrincipalType string
param tags object
@description('Name of the Foundry account. It is also the first part of the endpoint and must be unique across Azure. Empty: aif-<environmentName>-<suffix>.')
param accountName string = ''
@description('Name of the Foundry project. Empty: <environmentName>-project.')
param projectName string = ''
@description('Name of the model deployment the agent uses. Empty: the name of the model.')
param modelDeploymentName string = ''

var suffix = take(uniqueString(subscription().id, resourceGroup().id, environmentName), 6)
var accountResourceName = empty(accountName) ? 'aif-${environmentName}-${suffix}' : accountName
var projectResourceName = empty(projectName) ? '${environmentName}-project' : projectName
// The deployment name is what the agent references as its model; it is the name of the model, independent of the model version.
var deploymentResourceName = empty(modelDeploymentName) ? modelName : modelDeploymentName

// Built-in role "Azure AI User" (renamed "Foundry User"): create and run agents in the project. The person who deploys the app
// owns it, and the app's functions call the agent as its owner, so this one assignment is all the app needs.
var azureAiUserRoleId = '53ca6127-db72-4b80-b1b0-d745d6d5456d'

resource account 'Microsoft.CognitiveServices/accounts@2025-06-01' = {
  name: accountResourceName
  location: location
  tags: tags
  kind: 'AIServices'
  sku: {
    name: 'S0'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    customSubDomainName: accountResourceName
    allowProjectManagement: true
    // Entra ID only: no API keys exist for this account.
    disableLocalAuth: true
    publicNetworkAccess: 'Enabled'
  }
}

resource project 'Microsoft.CognitiveServices/accounts/projects@2025-06-01' = {
  parent: account
  name: projectResourceName
  location: location
  tags: tags
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    displayName: 'AI Capacity Planner'
    description: 'The advisor agent of the AI Capacity Planner, a Fabric app that forecasts the capacity needed by AI-generated DAX.'
  }
}

resource modelDeployment 'Microsoft.CognitiveServices/accounts/deployments@2025-06-01' = {
  parent: account
  name: deploymentResourceName
  sku: {
    name: modelSkuName
    capacity: modelCapacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: modelName
      version: modelVersion
    }
    versionUpgradeOption: 'OnceNewDefaultVersionAvailable'
  }
  dependsOn: [
    project
  ]
}

resource deployerRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: account
  name: guid(account.id, deployerPrincipalId, azureAiUserRoleId)
  properties: {
    principalId: deployerPrincipalId
    principalType: deployerPrincipalType
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', azureAiUserRoleId)
  }
}

output accountName string = account.name
output projectName string = project.name
output projectEndpoint string = 'https://${account.properties.customSubDomainName}.services.ai.azure.com/api/projects/${project.name}'
output modelDeploymentName string = modelDeployment.name
output accountResourceId string = account.id
output projectResourceId string = project.id
