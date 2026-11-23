// Subscription-scope entry point: creates the resource group and the Microsoft Foundry backend
// (account, project, model deployment, RBAC) of the advisor agent of the AI Capacity Planner.
targetScope = 'subscription'

@description('Short environment name used for resource names, for example "cuplanner".')
@minLength(3)
@maxLength(20)
param environmentName string = 'cuplanner'

@description('Azure region for the Foundry resource and model deployment.')
param location string = 'swedencentral'

@description('Resource group to create or reuse. Defaults to rg-<environmentName>-foundry.')
param resourceGroupName string = 'rg-${environmentName}-foundry'

@description('Model to deploy for the advisor agent.')
param modelName string = 'gpt-6.1-terra'

@description('Model version.')
param modelVersion string = '2026-10-26'

@description('Deployment SKU. GlobalStandard has the broadest regional availability.')
param modelSkuName string = 'GlobalStandard'

@description('Capacity in thousands of tokens per minute. One advisor conversation round is about 13K input tokens (about 35K for the first, while the three Skills load) and a full conversation about 100K, so 200K serves several admins at once; below 100K a busy minute is rate limited and the app waits and asks again.')
param modelCapacity int = 200

@description('Entra object ID of the person or pipeline that deploys the app. It owns the Rayfin app, whose functions call the agent as that identity, and it creates the agent: it receives Azure AI User on the Foundry account.')
param deployerPrincipalId string

@description('Name of the Foundry account. It is also the first part of the endpoint and must be unique across Azure. Empty: aif-<environmentName>-<suffix>.')
param accountName string = ''

@description('Name of the Foundry project. Empty: <environmentName>-project.')
param projectName string = ''

@description('Name of the model deployment the agent uses. Empty: the name of the model (for example gpt-6.1-terra).')
param modelDeploymentName string = ''

@description('Principal type of deployerPrincipalId.')
@allowed(['User', 'ServicePrincipal', 'Group'])
param deployerPrincipalType string = 'User'

param tags object = {
  workload: 'ai-capacity-planner'
  environment: environmentName
}

resource rg 'Microsoft.Resources/resourceGroups@2024-03-01' = {
  name: resourceGroupName
  location: location
  tags: tags
}

module foundry 'modules/foundry.bicep' = {
  name: 'foundry-${environmentName}'
  scope: rg
  params: {
    environmentName: environmentName
    location: location
    modelName: modelName
    modelVersion: modelVersion
    modelSkuName: modelSkuName
    modelCapacity: modelCapacity
    deployerPrincipalId: deployerPrincipalId
    deployerPrincipalType: deployerPrincipalType
    accountName: accountName
    projectName: projectName
    modelDeploymentName: modelDeploymentName
    tags: tags
  }
}

output resourceGroupName string = rg.name
output location string = location
output accountName string = foundry.outputs.accountName
output projectName string = foundry.outputs.projectName
output projectEndpoint string = foundry.outputs.projectEndpoint
output modelDeploymentName string = foundry.outputs.modelDeploymentName
output accountResourceId string = foundry.outputs.accountResourceId
output projectResourceId string = foundry.outputs.projectResourceId
