import {test,expect} from '@playwright/test';

async function login(page,name){await page.goto('/');await page.getByLabel('Username').fill(name);await page.getByLabel('Password').fill('browser-test-password');await page.getByRole('button',{name:'Sign in'}).click();await expect(page.getByRole('button',{name:'Sign out'})).toBeVisible();}
test('chat streams, persists locally, exports and stays separated by account',async({page},testInfo)=>{
  await login(page,'browseradmin');
  await page.getByLabel('Message').fill('A browser test question');
  await page.getByRole('button',{name:'Send'}).click();
  await expect(page.getByText('Hello from Watcher')).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('chat.png'),fullPage:true});
  await expect(page.getByRole('button',{name:'Send'})).toBeVisible();
  await page.reload();
  await expect(page.getByText('Hello from Watcher')).toBeVisible();
  const downloadPromise=page.waitForEvent('download');
  await page.getByRole('button',{name:'Export conversations'}).click();
  const download=await downloadPromise;expect(download.suggestedFilename()).toBe('watcher-conversations.json');
  const stream=await download.createReadStream();let content='';for await(const chunk of stream)content+=chunk;
  expect(JSON.parse(content).conversations[0].messages[1].content).toBe('Hello from Watcher');
  await page.getByRole('button',{name:'Sign out'}).click();
  await expect(page.getByRole('button',{name:'Sign in'})).toBeVisible();
  await login(page,'browseruser');
  await expect(page.getByText('Hello from Watcher')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Administration'})).toHaveCount(0);
  await page.getByLabel('Import conversation file').setInputFiles({name:'watcher.json',mimeType:'application/json',buffer:Buffer.from(content)});
  await expect(page.getByRole('status')).toHaveText('Imported 1 conversation.');
  await page.getByRole('button',{name:'A browser test question'}).click();
  await expect(page.getByText('Hello from Watcher')).toBeVisible();
  await page.getByLabel('Import conversation file').setInputFiles({name:'broken.json',mimeType:'application/json',buffer:Buffer.from('{bad')});
  await expect(page.getByRole('alert')).toContainText('Import failed');
});
test('administrator creates an account through the interface',async({page},testInfo)=>{
  await login(page,'browseradmin');
  await page.getByRole('button',{name:'Administration'}).click();
  await expect(page.getByRole('heading',{name:'Administration'})).toBeVisible();
  await page.getByRole('button',{name:'Disable model'}).click();
  await expect(page.getByText('Model disabled.')).toBeVisible();
  await page.getByRole('button',{name:'Enable model'}).click();
  await expect(page.getByText('Model enabled.')).toBeVisible();
  await page.getByLabel('Daily requests per account').fill('125');
  await page.getByRole('button',{name:'Save limit'}).click();
  await expect(page.getByText('Daily limit saved.')).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('administration.png'),fullPage:true});
  const username=`new-${testInfo.project.name}`;
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password',{exact:true}).fill('another-test-password');
  await page.getByRole('button',{name:'Create account'}).click();
  await expect(page.getByText('Account created.')).toBeVisible();
  await expect(page.getByText(username,{exact:true})).toBeVisible();
});
